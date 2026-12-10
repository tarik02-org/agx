/**
 * Durable background tool calls (`background_calls`) and their webhook watches (`background_call_watches`).
 * Arguments/execution context, tool results and webhook signing secrets are kept sealed by the caller; this store
 * holds only ciphertexts.
 */
import type * as Approval from "@agx-hub/domain/Approval";
import type * as Client from "@agx-hub/domain/Client";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Database from "./Database.ts";
import type * as McpContexts from "./McpContexts.ts";

export const CallId = Schema.String.check(Schema.isPattern(/^cal_[A-Za-z0-9_-]+$/)).pipe(Schema.brand("CallId"));
export type CallId = typeof CallId.Type;

export const WatchId = Schema.String.check(Schema.isPattern(/^wch_[A-Za-z0-9_-]+$/)).pipe(Schema.brand("WatchId"));
export type WatchId = typeof WatchId.Type;

export const CallKind = Schema.Literals(["upstream", "management", "access", "hub"]);
export type CallKind = typeof CallKind.Type;

export const CallStatus = Schema.Literals(["running", "pending_approval", "completed", "failed", "denied", "expired"]);
export type CallStatus = typeof CallStatus.Type;

export const SettledStatus = Schema.Literals(["completed", "failed", "denied", "expired"]);
export type SettledStatus = typeof SettledStatus.Type;

export const isSettledStatus = Schema.is(SettledStatus);

export const DeliveryStatus = Schema.Literals(["pending", "delivered", "failed"]);
export type DeliveryStatus = typeof DeliveryStatus.Type;

export interface StoredCall {
  readonly id: CallId;
  readonly organizationId: Session.OrganizationId | null;
  readonly userId: Session.UserId;
  readonly clientId: Client.ClientId;
  readonly contextId: McpContexts.ContextId;
  readonly approvalId: Approval.ApprovalId | null;
  readonly kind: CallKind;
  readonly server: string;
  readonly resourceId: Resource.ResourceId | null;
  readonly connectionName: Resource.ConnectionName | null;
  readonly tool: string;
  readonly status: CallStatus;
  readonly sealedPayload: Uint8Array | null;
  readonly sealedResult: Uint8Array | null;
  readonly errorMessage: string | null;
  readonly ownerInstanceId: string | null;
  readonly leaseExpiresAt: DateTime.Utc | null;
  readonly expiresAt: DateTime.Utc | null;
  readonly startedAt: DateTime.Utc;
  readonly settledAt: DateTime.Utc | null;
}

export interface StoredWatch {
  readonly id: WatchId;
  readonly callId: CallId;
  readonly callbackUrl: string;
  readonly sealedSecret: Uint8Array | null;
  readonly deliveryStatus: DeliveryStatus;
  readonly attempts: number;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  readonly nextAttemptAt: DateTime.Utc | null;
  readonly deliveredAt: DateTime.Utc | null;
  readonly createdAt: DateTime.Utc;
}

export interface InsertRunning {
  readonly id: CallId;
  readonly organizationId: Session.OrganizationId | null;
  readonly userId: Session.UserId;
  readonly clientId: Client.ClientId;
  readonly contextId: McpContexts.ContextId;
  readonly kind: CallKind;
  readonly server: string;
  readonly resourceId: Resource.ResourceId | null;
  readonly connectionName: Resource.ConnectionName | null;
  readonly tool: string;
  readonly ownerInstanceId: string;
  readonly leaseExpiresAt: Date;
  readonly startedAt: Date;
}

export interface UpsertPendingApproval {
  readonly id: CallId;
  readonly organizationId: Session.OrganizationId | null;
  readonly userId: Session.UserId;
  readonly clientId: Client.ClientId;
  readonly contextId: McpContexts.ContextId;
  readonly approvalId: Approval.ApprovalId;
  readonly kind: CallKind;
  readonly server: string;
  readonly resourceId: Resource.ResourceId | null;
  readonly connectionName: Resource.ConnectionName | null;
  readonly tool: string;
  readonly sealedPayload: Uint8Array;
  readonly expiresAt: Date;
  readonly startedAt: Date;
}

export interface SettleCall {
  readonly id: CallId;
  readonly status: SettledStatus;
  readonly sealedResult: Uint8Array | null;
  readonly errorMessage: string | null;
  readonly settledAt: Date;
}

export interface InsertWatch {
  readonly id: WatchId;
  readonly callId: CallId;
  readonly callbackUrl: string;
  readonly sealedSecret: Uint8Array | null;
  readonly nextAttemptAt: Date | null;
  readonly createdAt: Date;
}

export type BoundedInsertOutcome = "inserted" | "session_limit" | "user_limit";

export type BoundedPendingOutcome =
  | { readonly outcome: "inserted"; readonly id: CallId }
  | { readonly outcome: "existing"; readonly id: CallId }
  | { readonly outcome: "session_limit" }
  | { readonly outcome: "user_limit" };

export interface TransitionToPendingApproval {
  readonly id: CallId;
  readonly approvalId: Approval.ApprovalId;
  readonly sealedPayload: Uint8Array;
  readonly expiresAt: Date;
}

type Failure = Database.DatabaseError;

export class BackgroundCallStore extends Context.Service<
  BackgroundCallStore,
  {
    readonly insertRunning: (call: InsertRunning) => Effect.Effect<void, Failure>;
    /** Atomically checks session/user concurrency caps and inserts a `running` call inside a serialized transaction. */
    readonly insertRunningBounded: (
      call: InsertRunning & { readonly maxPerSession: number; readonly maxPerUser: number },
    ) => Effect.Effect<BoundedInsertOutcome, Failure>;
    /** Inserts a pending-approval call or returns the existing pending call ID for the same session and approval. */
    readonly upsertPendingApproval: (call: UpsertPendingApproval) => Effect.Effect<CallId, Failure>;
    /** Atomically checks session/user caps (skipping if already pending for the same approval) and upserts. */
    readonly upsertPendingApprovalBounded: (
      call: UpsertPendingApproval & { readonly maxPerSession: number; readonly maxPerUser: number },
    ) => Effect.Effect<BoundedPendingOutcome, Failure>;
    /** Transitions an already-detached `running` call in-place to `pending_approval` instead of creating a second row. */
    readonly transitionRunningToPendingApproval: (
      update: TransitionToPendingApproval,
    ) => Effect.Effect<boolean, Failure>;
    readonly findOwned: (query: {
      readonly id: CallId;
      readonly userId: Session.UserId;
      readonly contextId: McpContexts.ContextId;
    }) => Effect.Effect<Option.Option<StoredCall>, Failure>;
    readonly findManyOwned: (query: {
      readonly ids: ReadonlyArray<CallId>;
      readonly userId: Session.UserId;
      readonly contextId: McpContexts.ContextId;
    }) => Effect.Effect<ReadonlyArray<StoredCall>, Failure>;
    readonly findById: (id: CallId) => Effect.Effect<Option.Option<StoredCall>, Failure>;
    readonly listOwned: (query: {
      readonly userId: Session.UserId;
      readonly contextId: McpContexts.ContextId;
      readonly statuses?: ReadonlyArray<CallStatus> | undefined;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<StoredCall>, Failure>;
    readonly findPendingByApproval: (
      approvalId: Approval.ApprovalId,
    ) => Effect.Effect<ReadonlyArray<StoredCall>, Failure>;
    readonly findPendingByContextAndApproval: (query: {
      readonly contextId: McpContexts.ContextId;
      readonly approvalId: Approval.ApprovalId;
    }) => Effect.Effect<Option.Option<CallId>, Failure>;
    readonly countActiveBySession: (query: {
      readonly userId: Session.UserId;
      readonly contextId: McpContexts.ContextId;
    }) => Effect.Effect<number, Failure>;
    readonly countActiveByUser: (userId: Session.UserId) => Effect.Effect<number, Failure>;
    /** Pending calls whose linked approval was already approved, denied, or used (crash/race reconciliation). */
    readonly findPendingWithDecidedApproval: Effect.Effect<
      ReadonlyArray<{ readonly callId: CallId; readonly approvalId: Approval.ApprovalId }>,
      Failure
    >;
    /** Atomically moves a call from `pending_approval` to `running` for execution by `ownerInstanceId`. */
    readonly claimForExecution: (claim: {
      readonly id: CallId;
      readonly ownerInstanceId: string;
      readonly leaseExpiresAt: Date;
    }) => Effect.Effect<boolean, Failure>;
    /** Atomically settles an active call (`running` or `pending_approval`). */
    readonly settle: (call: SettleCall) => Effect.Effect<boolean, Failure>;
    /** Expires `pending_approval` calls past `expires_at` or whose approval disappeared; returns expired call IDs. */
    readonly expirePending: (query: {
      readonly now: Date;
      readonly errorMessage: string;
    }) => Effect.Effect<ReadonlyArray<CallId>, Failure>;
    readonly renewLeases: (query: {
      readonly ownerInstanceId: string;
      readonly leaseExpiresAt: Date;
    }) => Effect.Effect<void, Failure>;
    /** Fails all `running` calls owned by `ownerInstanceId` on graceful shutdown; returns failed call IDs. */
    readonly failOwnedRunning: (query: {
      readonly ownerInstanceId: string;
      readonly settledAt: Date;
      readonly errorMessage: string;
    }) => Effect.Effect<ReadonlyArray<CallId>, Failure>;
    /** Fails `running` calls whose lease expired after an ungraceful crash; returns failed call IDs. */
    readonly failExpiredLeases: (query: {
      readonly now: Date;
      readonly errorMessage: string;
      readonly excludeIds?: ReadonlyArray<CallId> | undefined;
    }) => Effect.Effect<ReadonlyArray<CallId>, Failure>;
    /** Deletes settled calls older than `before`; returns how many were removed. */
    readonly deleteSettled: (before: Date) => Effect.Effect<number, Failure>;
    readonly insertWatch: (watch: InsertWatch) => Effect.Effect<void, Failure>;
    /** Atomically checks `maxWatches` and inserts a watch; returns `false` if the cap was reached. */
    readonly insertWatchBounded: (
      watch: InsertWatch & { readonly maxWatches: number },
    ) => Effect.Effect<boolean, Failure>;
    readonly countWatchesByCall: (callId: CallId) => Effect.Effect<number, Failure>;
    readonly listWatchesByCall: (callId: CallId) => Effect.Effect<ReadonlyArray<StoredWatch>, Failure>;
    /** Atomically claims pending watches of settled calls due at `now`, pushing their lease to `leaseUntil`. */
    readonly claimDueWatches: (query: {
      readonly now: Date;
      readonly leaseUntil: Date;
      readonly callId?: CallId | undefined;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<StoredWatch>, Failure>;
    readonly markWatchDelivered: (update: {
      readonly id: WatchId;
      readonly statusCode: number;
      readonly deliveredAt: Date;
    }) => Effect.Effect<void, Failure>;
    readonly markWatchRetry: (update: {
      readonly id: WatchId;
      readonly statusCode: number | null;
      readonly error: string;
      readonly nextAttemptAt: Date;
    }) => Effect.Effect<void, Failure>;
    readonly markWatchFailed: (update: {
      readonly id: WatchId;
      readonly statusCode: number | null;
      readonly error: string;
    }) => Effect.Effect<void, Failure>;
  }
>()("@agx-hub/server/BackgroundCallStore") {}
