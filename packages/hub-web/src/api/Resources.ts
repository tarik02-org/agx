import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const update = Effect.fn("Resources.update")(function* (
  resourceId: Resource.ResourceId,
  payload: Resource.UpdateResource,
) {
  const api = yield* HubClient;
  return yield* api.resources.update({ params: { resourceId }, payload });
});

export const remove = Effect.fn("Resources.remove")(function* (resourceId: Resource.ResourceId) {
  const api = yield* HubClient;
  return yield* api.resources.delete({ params: { resourceId } });
});

export const share = Effect.fn("Resources.share")(function* (
  resourceId: Resource.ResourceId,
  payload: Resource.ShareResource,
) {
  const api = yield* HubClient;
  return yield* api.resources.share({ params: { resourceId }, payload });
});

/** Saves instructions anew as they were in an earlier version. */
export const rollback = Effect.fn("Resources.rollback")(function* (resourceId: Resource.ResourceId, version: number) {
  const api = yield* HubClient;
  return yield* api.resources.rollback({ params: { resourceId }, payload: { version } });
});

/** Creates a personal resource, then shares it as `sharing` says (with its creator, which writes their rule). */
export const createShared = Effect.fn("Resources.createShared")(function* (
  payload: Resource.CreateResource,
  sharing: Resource.ShareResource,
) {
  const api = yield* HubClient;
  const created = yield* api.resources.create({ payload });
  return yield* api.resources.share({ params: { resourceId: created.id }, payload: sharing });
});

/**
 * Turns a resource on for the signed-in user, everywhere: an organization's resource by a user rule, their own
 * personal one by sharing it with them.
 */
export const turnOnForMe = Effect.fn("Resources.turnOnForMe")(function* (resource: Resource.Resource) {
  const api = yield* HubClient;
  if (resource.ownerId === null) {
    yield* api.rules.setState({
      payload: {
        owner: Rule.Owner.cases.User.make({}),
        action: "add",
        targets: [Bundle.Item.cases.Resource.make({ resourceId: resource.id })],
      },
    });
    return;
  }
  yield* api.resources.share({
    params: { resourceId: resource.id },
    payload: Resource.ShareResource.cases.Me.make({}),
  });
});
