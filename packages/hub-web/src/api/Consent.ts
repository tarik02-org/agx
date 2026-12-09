import type * as OAuthConsent from "@agx-hub/domain/OAuthConsent";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

/** Records whether the user lets an OAuth client in; the answer says where the browser goes next. */
export const decide = Effect.fn("Consent.decide")(function* (decision: OAuthConsent.ConsentDecision) {
  const api = yield* HubClient;
  return yield* api.oauth.consent({ payload: decision });
});
