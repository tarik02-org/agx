import * as Session from "@agx-hub/domain/Session";
import type * as Resource from "@agx-hub/domain/Resource";
import * as Effect from "effect/Effect";

/** Who may change org-wide configuration (resources, bundles, teams, org and team rules): owners and admins. */
export const isManager = (membership: Session.Membership): boolean => membership.role !== "member";

/**
 * Who is asking: a user and their membership in the organization they act in. The web app's session and a harness's
 * credential both come down to one, so both interfaces go through the same checks.
 */
export interface Member {
  readonly userId: Session.UserId;
  readonly membership: Session.Membership;
}

/** Fails unless the member is an owner or admin of their organization. */
export const requireManager = (
  member: Pick<Member, "membership">,
  message = "Only owners and admins change the organization's configuration",
): Effect.Effect<void, Session.Forbidden> =>
  isManager(member.membership) ? Effect.void : Effect.fail(new Session.Forbidden({ message }));

/**
 * Who sees a resource: the organization's are everyone's; a personal one is its owner's, and once set up (not a draft)
 * also the owners' and admins', who may share it.
 */
export const visibleTo = (resource: Resource.Resource, userId: Session.UserId, manager: boolean): boolean =>
  resource.ownerId === null || resource.ownerId === userId || (manager && !resource.draft);

/** Who changes or deletes a resource: owners and admins, and a personal resource's owner. */
export const mayChange = (resource: Resource.Resource, userId: Session.UserId, manager: boolean): boolean =>
  manager || (resource.ownerId !== null && resource.ownerId === userId);

/** Whether a selection may hand a resource to a user: not a draft, and the organization's or theirs. */
export const servedTo = (resource: Resource.Resource, userId: Session.UserId): boolean =>
  !resource.draft && (resource.ownerId === null || resource.ownerId === userId);
