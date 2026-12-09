import type * as Organization from "@agx-hub/domain/Organization";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AuthStore } from "./AuthStore.ts";
import { Organizations } from "./Organizations.ts";

export const makeOrganizations = Effect.fn("makeOrganizations")(function* () {
  const store = yield* AuthStore;

  const membershipIn = (userId: Session.UserId, organizationId: Session.OrganizationId) =>
    store.membershipIn({ userId, organizationId });

  const member = Effect.fn("Organizations.member")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
  ) {
    return Option.fromNullishOr((yield* store.members(organizationId)).find((found) => found.user.id === userId));
  });

  const memberById = Effect.fn("Organizations.memberById")(function* (
    organizationId: Session.OrganizationId,
    memberId: Organization.MemberId,
  ) {
    return Option.fromNullishOr((yield* store.members(organizationId)).find((found) => found.id === memberId));
  });

  const team = Effect.fn("Organizations.team")(function* (organizationId: Session.OrganizationId, teamId: Team.TeamId) {
    return Option.fromNullishOr((yield* store.teams(organizationId)).find((found) => found.id === teamId));
  });

  const teamsOf = (organizationId: Session.OrganizationId, userId: Session.UserId) =>
    store.teamsOf({ organizationId, userId });

  return Organizations.of({
    user: store.user,
    membership: store.firstMembership,
    membershipIn,
    members: store.members,
    member,
    memberById,
    invitations: store.pendingInvitations,
    invitation: store.invitation,
    teams: store.teams,
    team,
    teamsOf,
  });
});

export const OrganizationsLive: Layer.Layer<Organizations, never, AuthStore> = Layer.effect(
  Organizations,
  makeOrganizations(),
);
