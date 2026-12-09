import type * as Bundle from "@agx-hub/domain/Bundle";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const create = Effect.fn("Bundles.create")(function* (payload: Bundle.CreateBundle) {
  const api = yield* HubClient;
  return yield* api.bundles.create({ payload });
});

export const update = Effect.fn("Bundles.update")(function* (bundleId: Bundle.BundleId, payload: Bundle.UpdateBundle) {
  const api = yield* HubClient;
  return yield* api.bundles.update({ params: { bundleId }, payload });
});

export const remove = Effect.fn("Bundles.remove")(function* (bundleId: Bundle.BundleId) {
  const api = yield* HubClient;
  return yield* api.bundles.delete({ params: { bundleId } });
});
