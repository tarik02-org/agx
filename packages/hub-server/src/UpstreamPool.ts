/**
 * Connections to upstream MCP servers, pooled per server URL and credential, and kept a while after their last use, or
 * for as long as a client listens for changes (`Upstream.listen`). Each connection listens for its server's change
 * notifications and publishes them on the `EventBus`; `invalidate` marks the cached lists as changed when they arrive,
 * on every replica.
 *
 * Lists are kept per connection (`ListCache`), and the last good one is never dropped for a failure: a harness drops
 * every tool of a server missing from a `tools/list`, so one slow or failing listing would take them away from every
 * session that lists again meanwhile (after a `list_changed`, or on reconnecting).
 */
import type * as Credential from "@agx-hub/domain/Credential";
import * as McpClient from "@agx-hub/mcp/McpClient";
import type * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as EventBus from "./EventBus.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";

/** Reaching or listing an upstream server failed. */
export class UpstreamFailed extends Schema.TaggedError<UpstreamFailed>()("UpstreamFailed", {
  url: Schema.String,
  description: Schema.String,
}) {
  override get message(): string {
    return this.description;
  }
}

/**
 * A pooled connection: one server URL reached with one credential, as it was when the connection was made; `personal`
 * when that credential is one user's connection, so every call on it runs for them.
 */
export class PoolKey extends Data.Class<{
  readonly url: string;
  readonly credentialId: Credential.CredentialId | null;
  readonly accessKey: string;
  readonly personal: boolean;
}> {}

export interface ResourceList {
  readonly resources: ReadonlyArray<McpSchema.Resource>;
  readonly templates: ReadonlyArray<McpSchema.ResourceTemplate>;
}

/**
 * One list (tools, prompts or resources) of every pooled connection, served stale rather than not at all:
 *
 * - a list younger than `freshFor` is served as is;
 * - an older one is served at once while the server is listed again in the background;
 * - a list marked changed (`invalidate`) is listed again, waiting at most `requestWait` for it, and served as it was
 *   when listing fails or takes longer;
 * - a server never listed yet is waited for at most `requestWait`, then left out of the answer.
 *
 * A listing goes on in the background after a request stops waiting for it. When a background listing finds the list
 * changed from the last one served (or a request was answered without it), it announces `UpstreamChanged`, so
 * listening clients list again. A failed listing is logged and not tried again for `retryAfter`.
 */
export interface ListCache<A> {
  /** The list of `key`'s server; fails only when it was never listed and cannot be now. */
  readonly get: (key: PoolKey) => Effect.Effect<A, UpstreamFailed>;
  /** The last list of `key`'s server, if it was ever listed. */
  readonly cached: (key: PoolKey) => Effect.Effect<Option.Option<A>>;
  /** Lists `key`'s server now, waiting for the answer, whatever is cached. */
  readonly fetch: (key: PoolKey) => Effect.Effect<A, UpstreamFailed>;
}

export interface UpstreamPool {
  /** The pooled connection for `key`, held until the scope closes. */
  readonly client: (key: PoolKey) => Effect.Effect<McpClient.McpClient["Service"], UpstreamFailed, Scope.Scope>;
  readonly tools: ListCache<ReadonlyArray<McpSchema.Tool>>;
  readonly prompts: ListCache<ReadonlyArray<McpSchema.Prompt>>;
  readonly resources: ListCache<ResourceList>;
  /** Marks the cached `list` of every connection to `url` as changed, after its server announced a change. */
  readonly invalidate: (url: string, list: EventBus.UpstreamList) => Effect.Effect<void>;
  /** Marks every cached list as changed, when this replica may have missed announcements. */
  readonly invalidateAll: Effect.Effect<void>;
  /** Forgets a connection, so the next use connects again, and marks its lists as changed. */
  readonly forget: (key: PoolKey) => Effect.Effect<void>;
}

/** How long a list is served without listing the server again. */
const freshFor = Duration.minutes(5);
/** How long after a failed listing the server is listed again. */
const retryAfter = Duration.seconds(30);
/**
 * How long a request waits for a listing before answering without it. Every request to `/mcp` (`initialize` too)
 * computes what it serves, so this bounds how long one slow server holds up every answer: harnesses give up on a
 * version negotiation within seconds and fall back to an older revision.
 */
const requestWait = Duration.seconds(3);
/** How long a listing may take at all, in the background. */
const listTimeout = Duration.seconds(20);

interface Listing<A> {
  readonly value: A;
  readonly at: number;
}

interface Slot<A> {
  /** The last list the server answered. */
  readonly last: Option.Option<Listing<A>>;
  /** The server announced a change since `last`, or its connection died: list it again before serving `last` fresh. */
  readonly changed: boolean;
  /** Counts the times the list was marked changed, so a listing that started before the last mark does not clear it. */
  readonly marks: number;
  /** The last listing failed, when, and why. */
  readonly failure: Option.Option<{ readonly at: number; readonly description: string }>;
  /** The listing running now. */
  readonly running: Option.Option<Deferred.Deferred<A, UpstreamFailed>>;
  /** A request was answered without this list, since there was none. */
  readonly missed: boolean;
}

const emptySlot = <A>(): Slot<A> => ({
  last: Option.none(),
  changed: false,
  marks: 0,
  failure: Option.none(),
  running: Option.none(),
  missed: false,
});

const makeListCache = <A>(options: {
  readonly what: string;
  readonly list: EventBus.UpstreamList;
  readonly lookup: (key: PoolKey) => Effect.Effect<A, UpstreamFailed>;
  /** Runs when a background listing found the list changed. */
  readonly onChanged: (key: PoolKey) => Effect.Effect<void>;
  /** Where background listings run, so they outlive the request that started them. */
  readonly scope: Scope.Scope;
}) => {
  // Mutated only in synchronous steps, which no other fiber interleaves with.
  const slots = MutableHashMap.empty<PoolKey, Slot<A>>();
  const slotOf = (key: PoolKey): Slot<A> => Option.getOrElse(MutableHashMap.get(slots, key), () => emptySlot<A>());
  const update = (key: PoolKey, change: (slot: Slot<A>) => Slot<A>) => {
    MutableHashMap.set(slots, key, change(slotOf(key)));
  };

  const settle = (key: PoolKey, exit: Exit.Exit<A, UpstreamFailed>, announce: boolean, marks: number) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const before = slotOf(key);
      if (Exit.isSuccess(exit)) {
        const value = exit.value;
        MutableHashMap.set(slots, key, {
          last: Option.some({ value, at: now }),
          changed: before.marks !== marks,
          marks: before.marks,
          failure: Option.none(),
          running: Option.none(),
          missed: false,
        });
        const changed = Option.match(before.last, {
          onNone: () => before.missed,
          onSome: (last) => !Equal.equals(last.value, value),
        });
        if (announce && changed) {
          yield* options.onChanged(key);
        }
        return;
      }
      const description = Option.getOrUndefined(
        Option.map(Cause.findErrorOption(exit.cause), (error) => error.description),
      );
      update(key, (slot) => ({
        ...slot,
        failure: Option.some({ at: now, description: description ?? `${options.what} failed` }),
        running: Option.none(),
      }));
      yield* Effect.logWarning(
        Option.isSome(before.last)
          ? "Listing an upstream server failed; serving its last list"
          : "Listing an upstream server failed; leaving it out",
      ).pipe(Effect.annotateLogs({ url: key.url, list: options.list, error: description ?? "interrupted" }));
    });

  /**
   * The listing of `key` running now, started if none is; `None` when the last one failed less than `retryAfter` ago
   * and `force` is not set. Uninterruptible: a listing marked running is always started.
   */
  const running = (key: PoolKey, force: boolean) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const slot = slotOf(key);
        if (Option.isSome(slot.running)) {
          return slot.running;
        }
        if (!force && Option.isSome(slot.failure) && now - slot.failure.value.at < Duration.toMillis(retryAfter)) {
          return Option.none<Deferred.Deferred<A, UpstreamFailed>>();
        }
        const deferred = Deferred.makeUnsafe<A, UpstreamFailed>();
        update(key, (current) => ({ ...current, running: Option.some(deferred) }));
        // A listing after an announced change is no news to announce again.
        const announce = !slot.changed;
        yield* options.lookup(key).pipe(
          Effect.exit,
          Effect.tap((exit) => settle(key, exit, announce, slot.marks)),
          Effect.flatMap((exit) => Deferred.done(deferred, exit)),
          Effect.forkIn(options.scope),
        );
        return Option.some(deferred);
      }),
    );

  /** Answers a request without the list, there being none: the listing that ends announces it (see `settle`). */
  const missed = (key: PoolKey, error: UpstreamFailed | undefined) =>
    Effect.suspend(() => {
      update(key, (slot) => ({ ...slot, missed: true }));
      return Effect.fail(
        error ??
          new UpstreamFailed({
            url: key.url,
            description: Option.match(slotOf(key).failure, {
              onNone: () => `${options.what} took longer than ${Duration.format(requestWait)}`,
              onSome: (failure) => failure.description,
            }),
          }),
      );
    });

  const get = (key: PoolKey): Effect.Effect<A, UpstreamFailed> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const slot = slotOf(key);
      const last = slot.last;
      if (Option.isSome(last) && !slot.changed && now - last.value.at < Duration.toMillis(freshFor)) {
        return last.value.value;
      }
      const listing = yield* running(key, false);
      if (Option.isSome(last) && !slot.changed) {
        // Stale while revalidating: the listing goes on in the background.
        return last.value.value;
      }
      if (Option.isNone(listing)) {
        // The last listing failed a moment ago (logged then).
        return yield* Option.match(last, {
          onSome: ({ value }) => Effect.succeed(value),
          onNone: () => missed(key, undefined),
        });
      }
      return yield* Deferred.await(listing.value).pipe(
        Effect.timeoutOption(requestWait),
        Effect.matchEffect({
          // Logged when the listing settled.
          onFailure: (error) =>
            Option.match(last, {
              onSome: ({ value }) => Effect.succeed(value),
              onNone: () => missed(key, error),
            }),
          onSuccess: Option.match({
            onSome: Effect.succeed,
            onNone: () =>
              Option.match(last, {
                onSome: ({ value }) =>
                  Effect.as(
                    Effect.logWarning("Listing an upstream server takes long; serving its last list").pipe(
                      Effect.annotateLogs({ url: key.url, list: options.list }),
                    ),
                    value,
                  ),
                onNone: () =>
                  Effect.andThen(
                    Effect.logWarning("Listing an upstream server takes long; answering without it").pipe(
                      Effect.annotateLogs({ url: key.url, list: options.list }),
                    ),
                    missed(key, undefined),
                  ),
              }),
          }),
        }),
      );
    });

  const cached = (key: PoolKey) => Effect.sync(() => Option.map(slotOf(key).last, (last) => last.value));

  const fetch = (key: PoolKey) =>
    Effect.flatMap(running(key, true), (listing) =>
      Option.match(listing, {
        // Unreachable: a forced listing always runs.
        onNone: () => missed(key, undefined),
        onSome: Deferred.await,
      }),
    );

  /** Marks the lists of the keys `matches` selects as changed, so they are listed again before served fresh. */
  const markChanged = (matches: (key: PoolKey) => boolean) =>
    Effect.sync(() => {
      for (const key of MutableHashMap.keys(slots)) {
        if (matches(key)) {
          update(key, (slot) => ({ ...slot, changed: true, marks: slot.marks + 1, failure: Option.none() }));
        }
      }
    });

  const cache: ListCache<A> = { get, cached, fetch };
  return { cache, markChanged };
};

export const make = Effect.fn("UpstreamPool.make")(function* () {
  const credentials = yield* UpstreamCredentials.UpstreamCredentials;
  const httpClient = yield* HttpClient.HttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const events = yield* EventBus.EventBus;
  const scope = yield* Effect.scope;

  // Every replica holding a connection to the server hears it, and each publishes: a client may hear a change twice.
  const announce = (url: string) =>
    McpClient.Notification.$match({
      ListChanged: ({ list }) => events.publish(EventBus.Event.cases.UpstreamChanged.make({ url, list })),
      ResourceUpdated: ({ uri }) => events.publish(EventBus.Event.cases.UpstreamResourceUpdated.make({ url, uri })),
    });

  const connect = (key: PoolKey) =>
    Effect.gen(function* () {
      const transformClient = yield* credentials.transform(key.credentialId).pipe(Effect.orDie);
      return yield* McpClient.make({
        url: key.url,
        transformClient,
        clientInfo: { name: "agx-hub", version: serverConfig.version },
        onNotification: announce(key.url),
      }).pipe(
        Effect.mapError((error) => new UpstreamFailed({ url: key.url, description: error.message })),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
    });

  const pool = yield* RcMap.make({ lookup: connect, idleTimeToLive: "5 minutes" });

  /** Runs `use` on the pooled connection for `key`, as an `UpstreamFailed` when it fails or takes too long. */
  const withClient = <A>(
    key: PoolKey,
    what: string,
    use: (client: McpClient.McpClient["Service"]) => Effect.Effect<A, McpError.McpProtocolError>,
  ) =>
    RcMap.get(pool, key).pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: listTimeout,
        orElse: () => Effect.fail(new UpstreamFailed({ url: key.url, description: `${what} timed out` })),
      }),
      Effect.catchTags({
        McpProtocolError: (error) => Effect.fail(new UpstreamFailed({ url: key.url, description: error.message })),
      }),
    );

  const listCache = <A>(
    list: EventBus.UpstreamList,
    what: string,
    use: (client: McpClient.McpClient["Service"]) => Effect.Effect<A, McpError.McpProtocolError>,
  ) =>
    makeListCache({
      what,
      list,
      lookup: (key) => withClient(key, what, use),
      onChanged: (key) => events.publish(EventBus.Event.cases.UpstreamChanged.make({ url: key.url, list })),
      scope,
    });

  const tools = listCache("tools", "Listing its tools", (client) => client.listTools);
  const prompts = listCache("prompts", "Listing its prompts", (client) => client.listPrompts);
  const resources = listCache("resources", "Listing its resources", (client) =>
    Effect.all({ resources: client.listResources, templates: client.listResourceTemplates }),
  );
  const lists = { tools, prompts, resources };

  const invalidate = (url: string, list: EventBus.UpstreamList) => lists[list].markChanged((key) => key.url === url);
  const invalidateAll = Effect.all(
    [tools.markChanged(() => true), prompts.markChanged(() => true), resources.markChanged(() => true)],
    { discard: true },
  );

  const forget = (key: PoolKey) =>
    Effect.all(
      [
        RcMap.invalidate(pool, key),
        tools.markChanged((candidate) => Equal.equals(candidate, key)),
        prompts.markChanged((candidate) => Equal.equals(candidate, key)),
        resources.markChanged((candidate) => Equal.equals(candidate, key)),
      ],
      { discard: true },
    );

  const pooled: UpstreamPool = {
    client: (key) => RcMap.get(pool, key),
    tools: tools.cache,
    prompts: prompts.cache,
    resources: resources.cache,
    invalidate,
    invalidateAll,
    forget,
  };
  return pooled;
});
