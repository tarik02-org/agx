/**
 * Approvals (`approvals`): calls of `ask` tools waiting for the user, and sessions' requests for access to a resource
 * on request. A call's arguments are kept as a preview sealed by the caller; the store only holds the ciphertext.
 */
import type * as Approval from "@agx-hub/domain/Approval";
import type * as Client from "@agx-hub/domain/Client";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";
import type * as McpContexts from "./McpContexts.ts";

/** Where an approval stands as stored; `expired` is computed from `expiresAt` when read. */
export type StoredStatus = "pending" | "approved" | "denied" | "used";

/** An approval as stored, with the names of its client and server. */
export interface Stored {
  readonly id: Approval.ApprovalId;
  readonly kind: Approval.ApprovalKind;
  readonly clientId: Client.ClientId;
  readonly clientName: string;
  readonly resourceId: Resource.ResourceId | null;
  /** The resource's name; `agx hub` for a change to agx hub. */
  readonly serverName: string;
  readonly tool: string;
  readonly sealedArguments: Uint8Array | null;
  readonly status: StoredStatus;
  readonly callStatus: Approval.CallExecutionStatus | null;
  readonly connection: Resource.ConnectionName | null;
  readonly reason: string | null;
  readonly place: Rule.Conditions | null;
  readonly contextId: McpContexts.ContextId | null;
  readonly granted: Approval.GrantKind | null;
  readonly createdAt: DateTime.Utc;
  readonly decidedAt: DateTime.Utc | null;
  readonly expiresAt: DateTime.Utc;
}

/** What a call waiting on an approval reads of it. */
export interface State {
  readonly kind: Approval.ApprovalKind;
  readonly status: StoredStatus;
  readonly granted: Approval.GrantKind | null;
  readonly expiresAt: DateTime.Utc;
}

/** A call of a tool with these arguments (`argumentsHash`), by a user through a client. */
export interface CallKey {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly clientId: Client.ClientId;
  readonly resourceId: Resource.ResourceId | null;
  readonly tool: string;
  readonly argumentsHash: string;
  /** Approvals valid at this time count. */
  readonly now: Date;
}

/** A pending approval of a call to write. */
export interface PendingCall extends CallKey {
  readonly id: string;
  readonly sealedArguments: Uint8Array;
  readonly contextId: McpContexts.ContextId | null;
  readonly expiresAt: Date;
}

/** A session's request for access to a resource's connection. */
export interface AccessKey {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly contextId: McpContexts.ContextId;
  readonly resourceId: Resource.ResourceId;
  readonly connection: Resource.ConnectionName;
  /** Requests valid at this time count. */
  readonly now: Date;
}

/** A pending access request to write. */
export interface PendingAccess extends AccessKey {
  readonly id: string;
  readonly clientId: Client.ClientId;
  readonly reason: string;
  readonly place: Rule.Conditions;
  readonly expiresAt: Date;
}

/** A decision on a pending approval. */
export interface Decision {
  readonly approvalId: Approval.ApprovalId;
  readonly status: "approved" | "denied";
  readonly granted: Approval.GrantKind | null;
  readonly decidedAt: Date;
  readonly expiresAt: Date;
}

type Failure = Database.DatabaseError;

export class ApprovalStore extends Context.Service<
  ApprovalStore,
  {
    /** The user's approvals in the organization, the newest 100. */
    readonly list: (owner: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<ReadonlyArray<Stored>, Failure>;
    readonly find: (approval: {
      readonly userId: Session.UserId;
      readonly approvalId: string;
    }) => Effect.Effect<Option.Option<Stored>, Failure>;
    /** Uses up the latest valid approval of the call another check does not hold; its ID, if there was one. */
    readonly useApprovedCall: (call: CallKey) => Effect.Effect<Option.Option<Approval.ApprovalId>, Failure>;
    /** The latest valid pending approval of the call, if any. */
    readonly findPendingCall: (call: CallKey) => Effect.Effect<Option.Option<Approval.ApprovalId>, Failure>;
    /** Writes the call's pending approval, or renews the one there is; answers its ID. */
    readonly upsertPendingCall: (call: PendingCall) => Effect.Effect<Approval.ApprovalId, Failure>;
    /** The latest valid pending access request, if any. */
    readonly findPendingAccess: (access: AccessKey) => Effect.Effect<Option.Option<Approval.ApprovalId>, Failure>;
    /** Writes the pending access request, or renews the one there is; answers its ID. */
    readonly upsertPendingAccess: (access: PendingAccess) => Effect.Effect<Approval.ApprovalId, Failure>;
    /** Records a decision on the approval if it is still pending; `false` when it is not. */
    readonly decide: (decision: Decision) => Effect.Effect<boolean, Failure>;
    readonly findState: (approvalId: Approval.ApprovalId) => Effect.Effect<Option.Option<State>, Failure>;
    /** Uses up an approved call's approval valid at `now`; `false` when there is none. */
    readonly use: (approval: {
      readonly approvalId: Approval.ApprovalId;
      readonly now: Date;
    }) => Effect.Effect<boolean, Failure>;
    /**
     * Deletes approvals used or denied before `before`, and those that ran out before it; answers how many.
     */
    readonly deleteSettled: (before: Date) => Effect.Effect<number, Failure>;
  }
>()("@agx-hub/server/ApprovalStore") {}
