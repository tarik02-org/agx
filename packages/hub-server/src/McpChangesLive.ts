import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import { makeNotifier } from "@agx-hub/mcp/McpServerLive";
import * as EventBus from "./EventBus.ts";
import * as UpstreamTools from "./UpstreamTools.ts";
import * as UpstreamServing from "./UpstreamServing.ts";
import { McpChanges } from "./McpChanges.ts";
import type { Watch } from "./McpChanges.ts";

interface Entry {
  readonly notifier: McpServer.Notifier;
  readonly watch: Watch | undefined;
  /** When a request last used the entry. */
  readonly seenAt: number;
}

/**
 * How long an entry nobody listens to is kept after its last request. A request may hand its notifier to a listen
 * stream that subscribes a moment later, so an entry is never dropped right after it was used.
 */
const idleMillis = 10 * 60 * 1000;

// Skills and system prompt edits come from the same selection, so any of them may have changed too. `skillsChanged`
// also sends `resources/list_changed`.
const allLists = (notifier: McpServer.Notifier) =>
  Effect.all(
    [
      notifier.toolsChanged,
      notifier.promptsChanged,
      notifier.skillsChanged(undefined),
      notifier.resourceUpdated(SystemPrompt.servedUri),
    ],
    { discard: true },
  );

const listOf = (notifier: McpServer.Notifier, list: EventBus.UpstreamList) =>
  ({ tools: notifier.toolsChanged, prompts: notifier.promptsChanged, resources: notifier.resourcesChanged })[list];

const inOrganization = (organizationId: string) => (_key: string, watch: Watch) =>
  watch.organizationId === organizationId;

const servedUrl = (url: string) => (_key: string, watch: Watch) => watch.serverIds.has(url);

export const makeMcpChanges = Effect.fn("makeMcpChanges")(function* () {
  const upstream = yield* UpstreamTools.UpstreamTools;
  const entries = yield* SynchronizedRef.make(new Map<string, Entry>());

  const entryFor = (key: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      SynchronizedRef.modifyEffect(entries, (current) => {
        const found = current.get(key);
        return found === undefined
          ? Effect.map(makeNotifier(), (notifier) => {
              const created: Entry = { notifier, watch: undefined, seenAt: now };
              return [created, new Map(current).set(key, created)] as const;
            })
          : Effect.succeed([found, new Map(current).set(key, { ...found, seenAt: now })] as const);
      }),
    );

  const notifierFor = (key: string) => Effect.map(entryFor(key), (entry) => entry.notifier);

  const watch = (key: string, next: Watch) =>
    Effect.andThen(
      entryFor(key),
      SynchronizedRef.update(entries, (current) => {
        const found = current.get(key);
        return found === undefined ? current : new Map(current).set(key, { ...found, watch: next });
      }),
    );

  /**
   * The entries with open streams that `matches` selects. Entries nobody listens to and no request used for a while
   * are dropped on the way: the next request under their key creates them again.
   */
  const listening = Effect.fn("McpChanges.listening")(function* (matches: (key: string, watch: Watch) => boolean) {
    const now = yield* Clock.currentTimeMillis;
    const current = yield* SynchronizedRef.get(entries);
    const selected: Array<Entry> = [];
    const idle: Array<string> = [];
    for (const [key, entry] of current) {
      const listeners = yield* entry.notifier.listeners;
      if (listeners === 0 && now - entry.seenAt > idleMillis) {
        idle.push(key);
      } else if (listeners > 0 && entry.watch !== undefined && matches(key, entry.watch)) {
        selected.push(entry);
      }
    }
    if (idle.length > 0) {
      yield* SynchronizedRef.update(entries, (latest) => {
        const next = new Map(latest);
        for (const key of idle) {
          const entry = next.get(key);
          // Kept if a request used it meanwhile.
          if (entry !== undefined && entry.seenAt === current.get(key)?.seenAt) {
            next.delete(key);
          }
        }
        return next;
      });
    }
    return selected;
  });

  const notify = (
    matches: (key: string, watch: Watch) => boolean,
    send: (entry: Entry) => Effect.Effect<void>,
  ): Effect.Effect<void> =>
    Effect.flatMap(listening(matches), (selected) => Effect.forEach(selected, send, { discard: true }));

  const dispatch = Effect.fn("McpChanges.dispatch")(function* (event: EventBus.Event) {
    yield* Effect.annotateCurrentSpan("event", event._tag);
    return yield* EventBus.Event.match(event, {
      ContextChanged: ({ context }) =>
        notify(
          (candidate) => candidate === EventBus.contextIdentity(context),
          (entry) => allLists(entry.notifier),
        ),
      SelectionChanged: ({ organizationId, userId }) =>
        notify(
          (_key, watch) =>
            (organizationId === null || watch.organizationId === organizationId) &&
            (userId === null || watch.userId === userId),
          (entry) => allLists(entry.notifier),
        ),
      ConfigChanged: ({ organizationId }) =>
        notify(inOrganization(organizationId), (entry) => allLists(entry.notifier)),
      SkillSourceUpdated: ({ organizationId, sourceId }) =>
        notify(inOrganization(organizationId), (entry) =>
          entry.notifier.skillsChanged(entry.watch?.skills.get(sourceId) ?? []),
        ),
      UpstreamChanged: ({ url, list }) =>
        Effect.andThen(
          upstream.invalidate(url, list),
          notify(servedUrl(url), (entry) => listOf(entry.notifier, list)),
        ),
      UpstreamResourceUpdated: ({ url, uri }) =>
        notify(servedUrl(url), (entry) =>
          Effect.forEach(
            entry.watch?.serverIds.get(url) ?? [],
            (serverId) => entry.notifier.resourceUpdated(UpstreamServing.proxiedUri(serverId, uri)),
            { discard: true },
          ),
        ),
      CallCancelled: () => Effect.void,
      // Heard by the call waiting for it (`Approvals.awaitDecision`) and `BackgroundCallWorker`.
      ApprovalDecided: () => Effect.void,
      // Heard by `hub_call_wait` (`BackgroundCalls.wait`).
      CallSettled: () => Effect.void,
      Resync: () =>
        Effect.andThen(
          upstream.invalidateAll,
          notify(
            () => true,
            (entry) => allLists(entry.notifier),
          ),
        ),
    });
  });

  return McpChanges.of({ notifierFor, watch, dispatch });
});

/** The service, and the consumer that dispatches every event of the bus for the lifetime of the layer. */
export const McpChangesLive: Layer.Layer<McpChanges, never, UpstreamTools.UpstreamTools | EventBus.EventBus> =
  Layer.effect(
    McpChanges,
    Effect.gen(function* () {
      const changes = yield* makeMcpChanges();
      const bus = yield* EventBus.EventBus;
      // Subscribed before the layer is ready, so no event published after start is missed.
      const subscription = yield* bus.subscribe;
      yield* PubSub.take(subscription).pipe(
        Effect.flatMap((event) =>
          changes
            .dispatch(event)
            .pipe(
              Effect.catchCause((cause) => Effect.logWarning("Could not notify MCP connections of a change", cause)),
            ),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      return changes;
    }),
  );
