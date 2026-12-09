import type * as Client from "@agx-hub/domain/Client";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const create = Effect.fn("Clients.create")(function* (payload: Client.CreateClient) {
  const api = yield* HubClient;
  return yield* api.clients.create({ payload });
});

export const update = Effect.fn("Clients.update")(function* (clientId: Client.ClientId, payload: Client.UpdateClient) {
  const api = yield* HubClient;
  return yield* api.clients.update({ params: { clientId }, payload });
});

export const remove = Effect.fn("Clients.remove")(function* (clientId: Client.ClientId) {
  const api = yield* HubClient;
  return yield* api.clients.delete({ params: { clientId } });
});

export const createApiToken = Effect.fn("Clients.createApiToken")(function* (
  clientId: Client.ClientId,
  payload: Client.CreateApiToken,
) {
  const api = yield* HubClient;
  return yield* api.clients.createApiToken({ params: { clientId }, payload });
});

export const revokeApiToken = Effect.fn("Clients.revokeApiToken")(function* (
  clientId: Client.ClientId,
  tokenId: Client.ApiTokenId,
) {
  const api = yield* HubClient;
  return yield* api.clients.revokeApiToken({ params: { clientId, tokenId } });
});

/** Signs an OAuth client (a harness signed in through the client) out. */
export const revokeOAuthGrant = Effect.fn("Clients.revokeOAuthGrant")(function* (
  clientId: Client.ClientId,
  oauthClientId: string,
) {
  const api = yield* HubClient;
  return yield* api.clients.revokeOAuthGrant({ params: { clientId, oauthClientId } });
});
