/**
 * The audit log (`audit_events`): every call of an upstream tool, and every change through agx hub's own management
 * tools, with who made it, through which client and agent, which server and tool, how it ended and how long it took;
 * never the arguments. Read a page at a time, filtered by any of those (`Audit.Filter`). It outlives the clients and
 * resources it names, so an event keeps the client's name as it was.
 */
import type * as Audit from "@agx-hub/domain/Audit";
import type * as Session from "@agx-hub/domain/Session";
import type * as Client from "@agx-hub/domain/Client";
import type * as Resource from "@agx-hub/domain/Resource";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";
import type * as MemberAccess from "./MemberAccess.ts";

type Failure = Database.DatabaseError;

/** The client a call came through, by its name then. */
export interface CallClient {
  readonly id: Client.ClientId;
  readonly name: string;
}

/** One call, for the audit log. */
export interface Call {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  /** The client it came through; `null` for a change made in the web app. */
  readonly client: CallClient | null;
  /** The upstream server; `null` for agx hub's own management tools. */
  readonly resourceId: Resource.ResourceId | null;
  readonly tool: string;
  /** The agent that made it; unknown for a change made in the web app. */
  readonly agent?: Audit.Agent | undefined;
}

export class AuditLog extends Context.Service<
  AuditLog,
  {
    /** Appends an event to the audit log. */
    readonly record: (call: Call, outcome: Audit.Outcome, durationMs: number) => Effect.Effect<void, Failure>;
    /**
     * Up to `limit` events passing `filter`, newest first. Owners and admins see the organization's events; members
     * their own.
     */
    readonly list: (
      member: MemberAccess.Member,
      limit: number,
      filter?: Audit.Filter,
    ) => Effect.Effect<ReadonlyArray<Audit.Entry>, Failure>;
    /** The values the events the member may see hold, for the audit log's filters. */
    readonly facets: (member: MemberAccess.Member) => Effect.Effect<Audit.Facets, Failure>;
  }
>()("@agx-hub/server/AuditLog") {}
