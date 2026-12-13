/**
 * Named reusable contexts (`contexts`) in an organization: either org-wide (`ownerId === null`) or personal.
 */
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";

export interface ContextKey {
  readonly organizationId: Session.OrganizationId;
  readonly contextId: NamedContext.ContextId;
}

export interface NewNamedContext extends ContextKey {
  readonly ownerId: Session.UserId | null;
  readonly name: string;
  readonly description: string;
  readonly clauses: ReadonlyArray<NamedContext.MatchClause>;
}

export interface NamedContextChange extends ContextKey {
  readonly name: string;
  readonly description: string;
  readonly clauses: ReadonlyArray<NamedContext.MatchClause>;
}

type Failure = Database.DatabaseError;

export class ContextStore extends Context.Service<
  ContextStore,
  {
    /** All contexts in the organization, by ID. */
    readonly list: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<NamedContext.NamedContext>, Failure>;
    readonly find: (key: ContextKey) => Effect.Effect<Option.Option<NamedContext.NamedContext>, Failure>;
    /** Inserts a named context; `false` when its ID is taken in the organization. */
    readonly insert: (context: NewNamedContext) => Effect.Effect<boolean, Failure>;
    /** `false` when there is no such context. */
    readonly update: (change: NamedContextChange) => Effect.Effect<boolean, Failure>;
    /** Rule IDs currently referencing this context. */
    readonly referencingRuleIds: (key: ContextKey) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** `false` when there was no such context. */
    readonly delete: (key: ContextKey) => Effect.Effect<boolean, Failure>;
    /** Deletes a member's personal contexts in the organization. */
    readonly deleteOwnedBy: (owner: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<number, Failure>;
  }
>()("@agx-hub/server/ContextStore") {}
