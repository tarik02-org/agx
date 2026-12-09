import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const rename = Effect.fn("OrganizationSettings.rename")(function* (name: string) {
  const api = yield* HubClient;
  return yield* api.organization.update({ payload: { name } });
});
