import type * as Selection from "@agx-hub/domain/Selection";
import type * as Organization from "@agx-hub/domain/Organization";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";

/**
 * Reads users, organizations, members and invitations from Better Auth's tables (`AuthStore`). Changes go through
 * Better Auth (`Auth`), which checks roles; reading the tables directly answers questions it has no API for without a
 * session, such as which organization the holder of an API token belongs to.
 */
export class Organizations extends Context.Service<
  Organizations,
  {
    readonly user: (userId: Session.UserId) => Effect.Effect<Option.Option<Session.User>, Database.DatabaseError>;
    /**
     * The organization a signed-in browser session acts in, for the web app and the API: the hub's one organization (the
     * data stays organization-scoped; should a user ever be in several, the first joined). Harness credentials act in
     * their client's organization instead (see `HarnessAuth`).
     */
    readonly membership: (
      userId: Session.UserId,
    ) => Effect.Effect<Option.Option<Session.Membership>, Database.DatabaseError>;
    /** The user's membership of this organization, if they are (still) a member of it. */
    readonly membershipIn: (
      userId: Session.UserId,
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<Option.Option<Session.Membership>, Database.DatabaseError>;
    readonly members: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Organization.Member>, Database.DatabaseError>;
    /** The user's membership of the organization, if they are a member. */
    readonly member: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<Option.Option<Organization.Member>, Database.DatabaseError>;
    /** The organization's member with this membership ID, if it has one. */
    readonly memberById: (
      organizationId: Session.OrganizationId,
      memberId: Organization.MemberId,
    ) => Effect.Effect<Option.Option<Organization.Member>, Database.DatabaseError>;
    /** Invitations not yet accepted, newest first. */
    readonly invitations: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Organization.Invitation>, Database.DatabaseError>;
    readonly invitation: (
      invitationId: Organization.InvitationId,
    ) => Effect.Effect<Option.Option<Organization.InvitationDetails>, Database.DatabaseError>;
    /** The organization's teams with their members, by name. */
    readonly teams: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Team.Team>, Database.DatabaseError>;
    readonly team: (
      organizationId: Session.OrganizationId,
      teamId: Team.TeamId,
    ) => Effect.Effect<Option.Option<Team.Team>, Database.DatabaseError>;
    /** The teams of the organization the user is a member of. */
    readonly teamsOf: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<Selection.TeamRef>, Database.DatabaseError>;
  }
>()("@agx-hub/server/Organizations") {}
