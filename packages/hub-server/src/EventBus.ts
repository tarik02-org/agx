/**
 * Events every replica hears: what changed that MCP connections may need to know about.
 *
 * Over PostgreSQL (`layerPg`), `publish` appends the event to the `bus_events` log and `NOTIFY`s its ID and payload on
 * one channel in the same statement; every replica `LISTEN`s on it, so an event published on one replica reaches the
 * MCP connections of all of them, the publisher's own included (PostgreSQL delivers a notification to every listening
 * session). A notification sent while a replica's listening connection is down is lost, so when the listener
 * reconnects the replica replays from the log every event it has not heard since its last one (with a minute of slack
 * for events committed out of ID order) and skips those it heard. Only when the log no longer reaches back that far
 * (the cleanup worker prunes it after `logRetention`) does it hand out `Resync`, "anything may have changed".
 * `layerMemory` serves a single process and tests.
 *
 * Publish after the change is committed: a listener that reads the database when it hears the event must see it.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** The list of an upstream server that changed. */
export const UpstreamList = Schema.Literals(["tools", "prompts", "resources"]);
export type UpstreamList = typeof UpstreamList.Type;

/**
 * Whose MCP context (`McpContexts`): the user, their client, the credential of it (an API token, or an OAuth client's
 * grant) and the launch the harness belongs to, as `mcp_contexts` keeps them.
 */
export const ContextKey = Schema.Struct({
  userId: Schema.String,
  clientId: Schema.String,
  apiTokenId: Schema.NullOr(Schema.String),
  oauthClientId: Schema.NullOr(Schema.String),
  launch: Schema.NullOr(Schema.String),
});
export interface ContextKey extends Schema.Schema.Type<typeof ContextKey> {}

/** A context key as one string, to look a connection up by in memory; never stored. */
export const contextIdentity = (key: ContextKey): string =>
  [key.userId, key.clientId, key.apiTokenId ?? "", key.oauthClientId ?? "", key.launch ?? ""]
    .map(encodeURIComponent)
    .join("/");

export const Event = Schema.TaggedUnion({
  /** A connection set a new context (`hub_set_context`), or got a grant for its session. */
  ContextChanged: { context: ContextKey },
  /**
   * What is selected may have changed for a user (their rules, teams, connections) or for everyone in an
   * organization (org and team rules); `null` matches any.
   */
  SelectionChanged: { organizationId: Schema.NullOr(Schema.String), userId: Schema.NullOr(Schema.String) },
  /** An organization's resources or bundles changed: their definitions, and so what selections hold. */
  ConfigChanged: { organizationId: Schema.String },
  /** A skill source moved to another version. */
  SkillSourceUpdated: { organizationId: Schema.String, sourceId: Schema.String },
  /** An upstream server announced that one of its lists changed. */
  UpstreamChanged: { url: Schema.String, list: UpstreamList },
  /** An upstream server announced an update of a resource agx hub subscribed to. */
  UpstreamResourceUpdated: { url: Schema.String, uri: Schema.String },
  /**
   * A 2025-era client cancelled a tool call (`notifications/cancelled`) in a request another replica may be serving
   * the call on; `call` is the call's key (see `McpServer.Definition.onCancel`).
   */
  CallCancelled: { call: Schema.String },
  /** The user decided an approval (`Approvals`): a call waiting for it, on whichever replica, goes on. */
  ApprovalDecided: { approvalId: Schema.String },
  /** Local only: this replica may have missed events it cannot replay (its listener was away too long). */
  Resync: {},
});
export type Event = typeof Event.Type;

const EventJson = Schema.fromJsonString(Event);
const encodeEvent = Schema.encodeEffect(EventJson);
const decodeEvent = Schema.decodeEffect(EventJson);

export class EventBus extends Context.Service<
  EventBus,
  {
    /** Sends `event` to every replica. Never fails: a lost event is logged, and listeners resync on reconnect. */
    readonly publish: (event: Event) => Effect.Effect<void>;
    /** The events from now on, until the scope closes. */
    readonly subscribe: Effect.Effect<PubSub.Subscription<Event>, never, Scope.Scope>;
  }
>()("@agx-hub/server/EventBus") {}

/**
 * One event as a transport carries it: its ID in the log and when it was logged (epoch milliseconds), both `null` for
 * transports without a log, and its payload.
 */
export interface Delivery {
  readonly id: bigint | null;
  readonly at: number | null;
  readonly payload: string;
}

/** Where a listener stood: the last log ID it knew of, and the log time of it, in epoch milliseconds. */
export interface Position {
  readonly id: bigint;
  readonly at: number;
}

/** How a bus reaches other replicas: a channel it sends payloads on and listens to, and optionally a log. */
export interface Transport<E> {
  readonly notify: (payload: string) => Effect.Effect<void, E>;
  /**
   * Starts listening on the channel, completing once the listener is in place; the stream holds what is sent from
   * then on, and fails or ends when the connection is lost. The listener stops when the scope closes.
   */
  readonly listen: Effect.Effect<Stream.Stream<Delivery, E>, E, Scope.Scope>;
  /** The newest position in the log; for a listener that just started, where it starts from. */
  readonly position?: Effect.Effect<Position, E> | undefined;
  /**
   * The logged events after `from` (with a minute of slack before its time, for events committed out of ID order),
   * but none at or before `floor`, where the listener started; oldest first. `None` when the log was pruned past
   * `from`, so events may be missing.
   */
  readonly replay?:
    | ((from: Position, floor: bigint) => Effect.Effect<Option.Option<ReadonlyArray<Delivery>>, E>)
    | undefined;
}

/** The PostgreSQL channel events go on. */
export const channel = "agx_hub_events";

/** How long the cleanup worker keeps logged events: a listener away longer than this resyncs instead of replaying. */
export const logRetention = Duration.hours(1);

/** How many heard IDs a bus remembers to skip in a replay; far more than one replay window holds. */
const rememberedIds = 50_000;

/**
 * A bus over `transport`: events published locally go out through it, and what it hears is handed to subscribers.
 * The listener runs for the lifetime of the scope and reconnects when it loses its connection, replaying what it
 * missed from the transport's log (or handing out `Resync` when it has none, or it does not reach back far enough).
 * The first listener is in place before the bus is returned, so nothing published after start is missed.
 */
export const make = <E>(transport: Transport<E>): Effect.Effect<EventBus["Service"], never, Scope.Scope> =>
  Effect.gen(function* () {
    const hub = yield* PubSub.unbounded<Event>();
    // What this bus heard: the newest position, and recent IDs, so a replay skips what was delivered live.
    const position = yield* Ref.make<Option.Option<Position>>(Option.none());
    // Mutated in place: a copy per event would copy up to `rememberedIds` entries each time. A `Set` keeps insertion
    // order, so its first entry is the oldest.
    const heard = new Set<bigint>();
    // Where the log stood when the first listener started; what was logged before then is not this bus's business.
    const floor = yield* Ref.make(0n);

    /** Whether `id` is new, remembering it; the oldest is forgotten past `rememberedIds`. */
    const remember = (id: bigint) =>
      Effect.sync(() => {
        if (heard.has(id)) {
          return false;
        }
        heard.add(id);
        if (heard.size > rememberedIds) {
          const [oldest] = heard;
          if (oldest !== undefined) {
            heard.delete(oldest);
          }
        }
        return true;
      });

    const hear = (delivery: Delivery) =>
      Effect.gen(function* () {
        const { id, at } = delivery;
        if (id !== null) {
          if (!(yield* remember(id))) {
            return;
          }
          yield* Ref.update(position, (current) =>
            Option.isSome(current) && current.value.id >= id
              ? current
              : Option.some({ id, at: at ?? Option.match(current, { onNone: () => 0, onSome: (found) => found.at }) }),
          );
        }
        const event = yield* decodeEvent(delivery.payload);
        yield* PubSub.publish(hub, event);
      }).pipe(
        Effect.catchTag("SchemaError", (error) => Effect.logWarning("Ignored an event that does not decode", error)),
      );

    /** After a reconnect: what was published while the listener was away, or `Resync` when that is unknown. */
    const catchUp = (since: Option.Option<Position>) =>
      Effect.gen(function* () {
        const replay = transport.replay;
        if (replay === undefined || Option.isNone(since)) {
          yield* PubSub.publish(hub, Event.cases.Resync.make({}));
          return;
        }
        const missed = yield* replay(since.value, yield* Ref.get(floor));
        if (Option.isNone(missed)) {
          yield* Effect.logWarning("The event listener was away longer than the event log reaches; resyncing");
          yield* PubSub.publish(hub, Event.cases.Resync.make({}));
          return;
        }
        yield* Effect.forEach(missed.value, hear, { discard: true });
      });

    const listening = yield* Latch.make(false);
    const connections = yield* Ref.make(0);
    const once = Effect.gen(function* () {
      const before = yield* Ref.get(position);
      const payloads = yield* transport.listen;
      const count = yield* Ref.updateAndGet(connections, (n) => n + 1);
      if (count === 1) {
        // Where the log stands as the first listener starts: a later replay begins here at the earliest.
        if (transport.position !== undefined) {
          const start = yield* transport.position;
          yield* Ref.set(floor, start.id);
          yield* Ref.update(position, (current) => (Option.isSome(current) ? current : Option.some(start)));
        }
        yield* listening.open;
      } else {
        yield* catchUp(before);
      }
      yield* Stream.runForEach(payloads, hear);
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) => Effect.logWarning("The event listener lost its connection; reconnecting", cause)),
    );
    yield* Effect.forkScoped(Effect.repeat(once, Schedule.spaced("1 second")));
    const started = yield* listening.await.pipe(Effect.timeoutOption("30 seconds"));
    if (Option.isNone(started)) {
      yield* Effect.logWarning("The event listener did not start in time; continuing without it for now");
    }

    const publish = (event: Event) =>
      encodeEvent(event).pipe(
        Effect.flatMap(transport.notify),
        Effect.catchCause((cause) => Effect.logWarning("Could not publish an event", cause)),
        Effect.withSpan("EventBus.publish", { attributes: { event: event._tag } }),
      );

    return EventBus.of({ publish, subscribe: PubSub.subscribe(hub) });
  }).pipe(Effect.withSpan("EventBus.make"));

/** A bus for one process: what is published is heard right away, by this process only. */
export const makeMemory = Effect.fn("EventBus.makeMemory")(function* () {
  const hub = yield* PubSub.unbounded<Event>();
  return EventBus.of({
    publish: (event) => PubSub.publish(hub, event).pipe(Effect.asVoid),
    subscribe: PubSub.subscribe(hub),
  });
});

export const layerMemory: Layer.Layer<EventBus> = Layer.effect(EventBus, makeMemory());

/** A notification's payload: `<id> <log time in epoch milliseconds> <event JSON>`. */
const parseNotification = (payload: string): Delivery => {
  const match = /^(\d+) (\d+) /.exec(payload);
  const [prefix, id, at] = match ?? [];
  return prefix === undefined || id === undefined || at === undefined
    ? { id: null, at: null, payload }
    : { id: BigInt(id), at: Number(at), payload: payload.slice(prefix.length) };
};

// IDs and times travel as text: drivers answer `bigint` columns as strings or numbers.
const LogRow = Schema.Struct({ id: Schema.BigIntFromString, at: Schema.FiniteFromString, payload: Schema.String });
const decodeLogRows = Schema.decodeUnknownEffect(Schema.Array(LogRow));
const PositionRow = Schema.Struct({ id: Schema.BigIntFromString, at: Schema.FiniteFromString });
const decodePositionRows = Schema.decodeUnknownEffect(Schema.Array(PositionRow));
const OldestRow = Schema.Struct({
  id: Schema.NullOr(Schema.BigIntFromString),
  at: Schema.NullOr(Schema.FiniteFromString),
});
const decodeOldestRows = Schema.decodeUnknownEffect(Schema.Array(OldestRow));

/**
 * The transport over a PostgreSQL database: an insert into `bus_events` that `pg_notify`s on `channel` in the same
 * statement, a listener on `channel` (`listen`, one reserved connection that `LISTEN`s), and the log to replay from.
 */
export const pgTransport = <E>(
  listen: Effect.Effect<Stream.Stream<string, E>, E, Scope.Scope>,
  sql: SqlClient.SqlClient,
): Transport<E | SqlError.SqlError | Schema.SchemaError> => {
  const stamp = sql.literal(`((extract(epoch FROM created_at) * 1000)::bigint)::text`);
  return {
    notify: (payload) =>
      sql`
        WITH logged AS (INSERT INTO bus_events (payload) VALUES (${payload}) RETURNING id, created_at, payload)
        SELECT pg_notify(${channel}, id::text || ' ' || ${stamp} || ' ' || payload) FROM logged
      `.pipe(Effect.asVoid),
    listen: Effect.map(listen, Stream.map(parseNotification)),
    position: Effect.flatMap(
      sql`
        SELECT coalesce(max(id), 0)::text AS id, ((extract(epoch FROM clock_timestamp()) * 1000)::bigint)::text AS at
        FROM bus_events
      `,
      decodePositionRows,
    ).pipe(Effect.map((rows) => ({ id: rows[0]?.id ?? 0n, at: rows[0]?.at ?? 0 }))),
    replay: (from, floor) =>
      Effect.gen(function* () {
        const since = DateTime.toDateUtc(DateTime.makeUnsafe(from.at - 60_000));
        const [oldest] = yield* Effect.flatMap(
          sql`
            SELECT id::text AS id, ${stamp} AS at FROM bus_events WHERE id = (SELECT min(id) FROM bus_events)
          `,
          decodeOldestRows,
        );
        // Pruned past `from`: the oldest event left is newer than it, and not just the next one after it.
        if (
          oldest?.id !== null &&
          oldest?.id !== undefined &&
          oldest.at !== null &&
          oldest.id > from.id + 1n &&
          oldest.at > from.at
        ) {
          return Option.none();
        }
        const rows = yield* Effect.flatMap(
          sql`
            SELECT id::text AS id, ${stamp} AS at, payload FROM bus_events
            WHERE id > ${floor} AND (id > ${from.id} OR created_at >= ${since})
            ORDER BY id
          `,
          decodeLogRows,
        );
        return Option.some(rows.map((row): Delivery => ({ id: row.id, at: row.at, payload: row.payload })));
      }),
  };
};

/** The bus of a deployment: over the PostgreSQL pool, across every replica. */
export const layerPg: Layer.Layer<EventBus, never, PgClient.PgClient | SqlClient.SqlClient> = Layer.effect(
  EventBus,
  Effect.gen(function* () {
    const client = yield* PgClient.PgClient;
    const sql = yield* SqlClient.SqlClient;
    const listen = Effect.map(client.listen(channel), (queue) =>
      Stream.fromQueue(queue).pipe(Stream.map((note) => note.payload)),
    );
    return yield* make(pgTransport(listen, sql));
  }),
);
