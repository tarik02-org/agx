/** The audit log's events (`audit_events`), read with the names of the users who made them. */
import type * as Audit from "@agx-hub/domain/Audit";
import type * as Client from "@agx-hub/domain/Client";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";

/** The events a reader sees: the organization's, or only `userId`'s when set. */
export interface Scope {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId | null;
}

/** An event to append. */
export interface Event {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly client: { readonly id: Client.ClientId; readonly name: string } | null;
  readonly agent: Audit.Agent;
  readonly resourceId: Resource.ResourceId | null;
  readonly tool: string;
  readonly outcome: Audit.Outcome;
  readonly durationMs: number;
}

/** A page of the events in a scope. */
export interface Page {
  readonly scope: Scope;
  readonly limit: number;
  readonly filter: Audit.Filter;
}

export class AuditStore extends Context.Service<
  AuditStore,
  {
    readonly insert: (event: Event) => Effect.Effect<void, Database.DatabaseError>;
    /** Up to `limit` events of the scope passing `filter`, newest first. */
    readonly list: (page: Page) => Effect.Effect<ReadonlyArray<Audit.Entry>, Database.DatabaseError>;
    /** The values the scope's events hold, for the audit log's filters. */
    readonly facets: (scope: Scope) => Effect.Effect<Audit.Facets, Database.DatabaseError>;
    /** Deletes the events made before `before`; answers how many. */
    readonly deleteBefore: (before: Date) => Effect.Effect<number, Database.DatabaseError>;
  }
>()("@agx-hub/server/AuditStore") {}
