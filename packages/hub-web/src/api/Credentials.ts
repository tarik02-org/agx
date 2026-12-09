import type * as Credential from "@agx-hub/domain/Credential";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const create = Effect.fn("Credentials.create")(function* (payload: Credential.CreateCredential) {
  const api = yield* HubClient;
  return yield* api.credentials.create({ payload });
});

export const update = Effect.fn("Credentials.update")(function* (
  credentialId: Credential.CredentialId,
  payload: Credential.UpdateCredential,
) {
  const api = yield* HubClient;
  return yield* api.credentials.update({ params: { credentialId }, payload });
});

export const remove = Effect.fn("Credentials.remove")(function* (credentialId: Credential.CredentialId) {
  const api = yield* HubClient;
  return yield* api.credentials.delete({ params: { credentialId } });
});

/** Starts signing a shared OAuth credential in: where to send the browser. */
export const authorize = Effect.fn("Credentials.authorize")(function* (credentialId: Credential.CredentialId) {
  const api = yield* HubClient;
  return yield* api.credentials.authorize({ params: { credentialId }, payload: {} });
});
