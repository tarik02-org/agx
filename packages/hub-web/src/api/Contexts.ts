import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const create = Effect.fn("Contexts.create")(function* (payload: NamedContext.CreateNamedContext) {
  const api = yield* HubClient;
  return yield* api.contexts.create({ payload });
});

export const update = Effect.fn("Contexts.update")(function* (
  contextId: NamedContext.ContextId,
  payload: NamedContext.UpdateNamedContext,
) {
  const api = yield* HubClient;
  return yield* api.contexts.update({ params: { contextId }, payload });
});

export const remove = Effect.fn("Contexts.remove")(function* (contextId: NamedContext.ContextId) {
  const api = yield* HubClient;
  return yield* api.contexts.delete({ params: { contextId } });
});
