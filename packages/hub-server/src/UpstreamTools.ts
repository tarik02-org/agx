/**
 * The upstream MCP servers of a connection's selection, as tools, prompts and resources of agx hub's `/mcp` endpoint
 * (`UpstreamServing`), reached over pooled connections (`UpstreamPool`) and called through `UpstreamCall`.
 */
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Selection from "@agx-hub/domain/Selection";
import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";
import type * as EventBus from "./EventBus.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as UpstreamServing from "./UpstreamServing.ts";
import type * as MemberAccess from "./MemberAccess.ts";

/** The hub's own failures: a query, decoding or encoding our values, sealing or opening a secret. */
type Failure = Database.DatabaseError | Schema.SchemaError | Encryption.EncryptionFailed | Encryption.OpenFailure;

export class UpstreamTools extends Context.Service<
  UpstreamTools,
  {
    /** The tools and reports of the selection's MCP servers for a connection. */
    readonly forConnection: (
      principal: HarnessAuth.Principal,
      selection: Selection.Selection,
      session: UpstreamServing.ContextGrants,
    ) => Effect.Effect<UpstreamServing.Upstream, Failure>;
    /** Forgets the cached `list` of every connection to `url`, after its server announced a change. */
    readonly invalidate: (url: string, list: EventBus.UpstreamList) => Effect.Effect<void>;
    /** Forgets every cached list, when this replica may have missed announcements. */
    readonly invalidateAll: Effect.Effect<void>;
    /** A server's tools fetched now with the member's own access to it, for the web app. */
    readonly preview: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
    ) => Effect.Effect<Credential.ServerTools, Resource.ResourceNotFound | Failure>;
  }
>()("@agx-hub/server/UpstreamTools") {}
