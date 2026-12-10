/**
 * Executes detached `pending_approval` background calls once their approval is decided, and reconciles calls/webhooks
 * across restarts and replicas.
 */
import type * as Approval from "@agx-hub/domain/Approval";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as BackgroundCalls from "./BackgroundCalls.ts";

export class BackgroundCallWorker extends Context.Service<
  BackgroundCallWorker,
  {
    /** Processes any pending background calls linked to `approvalId` after a decision. */
    readonly handleApproval: (approvalId: Approval.ApprovalId) => Effect.Effect<void, BackgroundCalls.Failure>;
    /** Runs one reconciliation pass: expires overdue approvals, fails abandoned leases, executes decided calls, delivers due webhooks. */
    readonly reconcile: Effect.Effect<void, BackgroundCalls.Failure>;
  }
>()("@agx-hub/server/BackgroundCallWorker") {}
