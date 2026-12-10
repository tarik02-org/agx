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
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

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
export type ContextKey = typeof ContextKey.Type;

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
  /** A background call reached a terminal status (`BackgroundCalls`): waiters on any replica wake up. */
  CallSettled: { callId: Schema.String },
  /** Local only: this replica may have missed events it cannot replay (its listener was away too long). */
  Resync: {},
});
export type Event = typeof Event.Type;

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
