import type * as Credential from "@agx-hub/domain/Credential";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as SecretRequest from "@agx-hub/domain/SecretRequest";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

/** Saves the user's token or headers as one of their connections to a server, made if it does not exist. */
export const connect = Effect.fn("Connections.connect")(function* (
  resourceId: Resource.ResourceId,
  connection: Resource.ConnectionName,
  payload: Credential.PersonalSecretInput,
) {
  const api = yield* HubClient;
  return yield* api.connections.connect({ params: { resourceId, connection }, payload });
});

/** Starts signing one of the user's connections in with an OAuth method: where to send the browser. */
export const authorize = Effect.fn("Connections.authorize")(function* (
  resourceId: Resource.ResourceId,
  connection: Resource.ConnectionName,
  payload: Credential.StartAuthorization,
) {
  const api = yield* HubClient;
  return yield* api.connections.authorize({ params: { resourceId, connection }, payload });
});

export const rename = Effect.fn("Connections.rename")(function* (
  resourceId: Resource.ResourceId,
  connection: Resource.ConnectionName,
  name: Resource.ConnectionName,
) {
  const api = yield* HubClient;
  return yield* api.connections.rename({ params: { resourceId, connection }, payload: { name } });
});

export const reorder = Effect.fn("Connections.reorder")(function* (
  resourceId: Resource.ResourceId,
  names: ReadonlyArray<Resource.ConnectionName>,
) {
  const api = yield* HubClient;
  return yield* api.connections.reorder({ params: { resourceId }, payload: { names } });
});

export const disconnect = Effect.fn("Connections.disconnect")(function* (
  resourceId: Resource.ResourceId,
  connection: Resource.ConnectionName,
) {
  const api = yield* HubClient;
  return yield* api.connections.disconnect({ params: { resourceId, connection } });
});

/** Answers a harness's request for a secret: the token or headers it asked for, kept as the user's connection. */
export const submitSecret = Effect.fn("Connections.submitSecret")(function* (
  requestId: SecretRequest.SecretRequestId,
  payload: Credential.PersonalSecretInput,
) {
  const api = yield* HubClient;
  return yield* api.secretRequests.submit({ params: { requestId }, payload });
});

/** Finishes a `loopback` sign-in with the address the provider sent the browser back to, pasted by the user. */
export const completeSignIn = Effect.fn("Connections.completeSignIn")(function* (url: string) {
  const api = yield* HubClient;
  return yield* api.upstreamSignIns.complete({ payload: { url } });
});
