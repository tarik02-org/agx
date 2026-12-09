import type * as Approval from "@agx-hub/domain/Approval";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const decide = Effect.fn("Approvals.decide")(function* (
  approvalId: Approval.ApprovalId,
  payload: Approval.Decision,
) {
  const api = yield* HubClient;
  return yield* api.approvals.decide({ params: { approvalId }, payload });
});
