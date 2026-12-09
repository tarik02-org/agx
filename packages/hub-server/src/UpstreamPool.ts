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
import type * as McpClient from "@agx-hub/mcp/McpClient";
import * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";
import type * as EventBus from "./EventBus.ts";

/** Reaching or listing an upstream server failed. */
export class UpstreamFailed extends Schema.TaggedError<UpstreamFailed>()("UpstreamFailed", {
  url: Schema.String,
  /** What went wrong, for people: the server's or the SDK's words, or agx hub's own account. */
  description: Schema.String,
  /** The failed connection or request; absent when the server took too long. */
  cause: Schema.optional(Schema.Union([McpError.McpConnectError, McpError.McpProtocolError])),
}) {
  override get message(): string {
    return `Upstream server ${this.url} failed`;
  }

  get summary(): string {
    return this.description;
  }
}

/** Reading the credential to connect with failed: the hub's own failure, not the server's. */
export type AccessFailure = Database.DatabaseError | Encryption.OpenFailure;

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
  readonly get: (key: PoolKey) => Effect.Effect<A, UpstreamFailed | AccessFailure>;
  /** The last list of `key`'s server, if it was ever listed. */
  readonly cached: (key: PoolKey) => Effect.Effect<Option.Option<A>>;
  /** Lists `key`'s server now, waiting for the answer, whatever is cached. */
  readonly fetch: (key: PoolKey) => Effect.Effect<A, UpstreamFailed | AccessFailure>;
}

export class UpstreamPool extends Context.Service<
  UpstreamPool,
  {
    /** The pooled connection for `key`, held until the scope closes. */
    readonly client: (
      key: PoolKey,
    ) => Effect.Effect<McpClient.McpClient["Service"], UpstreamFailed | AccessFailure, Scope.Scope>;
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
>()("@agx-hub/server/UpstreamPool") {}
