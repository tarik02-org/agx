import type * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

/** Forgets a captured default prompt; the next launch of that harness version and model captures it again. */
export const removeCaptured = Effect.fn("SystemPrompts.removeCaptured")(function* (
  capturedId: SystemPrompt.CapturedId,
) {
  const api = yield* HubClient;
  return yield* api.systemPrompts.deleteCaptured({ params: { capturedId } });
});
