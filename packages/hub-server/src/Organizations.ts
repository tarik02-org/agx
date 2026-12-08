import type { Selection } from "@agx-hub/domain";
import { Organization, Session, Team } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Database from "./Database.ts";
import * as Live from "./Live.ts";

/**
 * Reads users, organizations, members and invitations from Better Auth's tables. Changes go through Better Auth
 * (`Auth`), which checks roles; reading the tables directly answers questions it has no API for without a session,
 * such as which organization the holder of an API token belongs to.
 */
export class Organizations extends Context.Service<
  Organizations,
  {
    readonly user: (userId: Session.UserId) => Effect.Effect<Option.Option<Session.User>, Database.Failure>;
    /**
     * The organization a signed-in browser session acts in, for the web app and the API: the hub's one organization (the
     * data stays organization-scoped; should a user ever be in several, the first joined). Harness credentials act in
     * their machine's organization instead (see `HarnessAuth`).
     */
    readonly membership: (userId: Session.UserId) => Effect.Effect<Option.Option<Session.Membership>, Database.Failure>;
    /** The user's membership of this organization, if they are (still) a member of it. */
    readonly membershipIn: (
      userId: Session.UserId,
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<Option.Option<Session.Membership>, Database.Failure>;
    readonly members: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Organization.Member>, Database.Failure>;
    /** The user's membership of the organization, if they are a member. */
    readonly member: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<Option.Option<Organization.Member>, Database.Failure>;
    /** The organization's member with this membership ID, if it has one. */
    readonly memberById: (
      organizationId: Session.OrganizationId,
      memberId: Organization.MemberId,
    ) => Effect.Effect<Option.Option<Organization.Member>, Database.Failure>;
    /** Invitations not yet accepted, newest first. */
    readonly invitations: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Organization.Invitation>, Database.Failure>;
    readonly invitation: (
      invitationId: Organization.InvitationId,
    ) => Effect.Effect<Option.Option<Organization.InvitationDetails>, Database.Failure>;
    /** The organization's teams with their members, by name. */
    readonly teams: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Team.Team>, Database.Failure>;
    readonly team: (
      organizationId: Session.OrganizationId,
      teamId: Team.TeamId,
    ) => Effect.Effect<Option.Option<Team.Team>, Database.Failure>;
    /** The teams of the organization the user is a member of. */
    readonly teamsOf: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<Selection.TeamRef>, Database.Failure>;
  }
>()("@agx-hub/server/Organizations") {}

const UserRow = Schema.Struct({
  id: Session.UserId,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
});

const MembershipRow = Schema.Struct({
  id: Session.OrganizationId,
  name: Schema.String,
  slug: Schema.String,
  role: Session.Role,
});

const MemberRow = Schema.Struct({
  id: Organization.MemberId,
  role: Session.Role,
  createdAt: Schema.DateTimeUtcFromDate,
  userId: Session.UserId,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
});

const InvitationRow = Schema.Struct({
  id: Organization.InvitationId,
  email: Schema.String,
  role: Session.Role,
  status: Organization.InvitationStatus,
  expiresAt: Schema.DateTimeUtcFromDate,
});

const InvitationDetailsRow = Schema.Struct({
  ...InvitationRow.fields,
  organizationName: Schema.String,
  inviterName: Schema.String,
});

const TeamRow = Schema.Struct({
  id: Team.TeamId,
  name: Schema.String,
  createdAt: Schema.DateTimeUtcFromDate,
});

const TeamMemberRow = Schema.Struct({
  teamId: Team.TeamId,
  ...UserRow.fields,
});

const TeamRefRow = Schema.Struct({ id: Team.TeamId, name: Schema.String });

export const make = Effect.fn("Organizations.make")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const user = SqlSchema.findOneOption({
    Request: Session.UserId,
    Result: UserRow,
    execute: (userId) => sql`SELECT id, name, email, image FROM users WHERE id = ${userId}`,
  });

  const membership = SqlSchema.findOneOption({
    Request: Session.UserId,
    Result: MembershipRow,
    execute: (userId) => sql`
      SELECT o.id, o.name, o.slug, m.role
      FROM members m JOIN organizations o ON o.id = m.organization_id
      WHERE m.user_id = ${userId}
      ORDER BY m.created_at
      LIMIT 1
    `,
  });

  const findMembershipIn = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, organizationId: Session.OrganizationId }),
    Result: MembershipRow,
    execute: ({ userId, organizationId }) => sql`
      SELECT o.id, o.name, o.slug, m.role
      FROM members m JOIN organizations o ON o.id = m.organization_id
      WHERE m.user_id = ${userId} AND m.organization_id = ${organizationId}
    `,
  });
  const membershipIn = (userId: Session.UserId, organizationId: Session.OrganizationId) =>
    findMembershipIn({ userId, organizationId });

  const findMembers = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: MemberRow,
    execute: (organizationId) => sql`
      SELECT m.id, m.role, m.created_at AS "createdAt", u.id AS "userId", u.name, u.email, u.image
      FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = ${organizationId}
      ORDER BY m.created_at
    `,
  });

  const invitations = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: InvitationRow,
    execute: (organizationId) => sql`
      SELECT id, email, role, status, expires_at AS "expiresAt" FROM invitations
      WHERE organization_id = ${organizationId} AND status = 'pending'
      ORDER BY created_at DESC
    `,
  });

  const invitation = SqlSchema.findOneOption({
    Request: Organization.InvitationId,
    Result: InvitationDetailsRow,
    execute: (invitationId) => sql`
      SELECT i.id, i.email, i.role, i.status, i.expires_at AS "expiresAt", o.name AS "organizationName", u.name AS "inviterName"
      FROM invitations i
      JOIN organizations o ON o.id = i.organization_id
      JOIN users u ON u.id = i.inviter_id
      WHERE i.id = ${invitationId}
    `,
  });

  const members = Effect.fn("Organizations.members")(function* (organizationId: Session.OrganizationId) {
    const rows = yield* findMembers(organizationId);
    return rows.map((row): Organization.Member => ({
      id: row.id,
      role: row.role,
      createdAt: row.createdAt,
      user: { id: row.userId, name: row.name, email: row.email, image: row.image },
    }));
  });

  const member = Effect.fn("Organizations.member")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
  ) {
    return Option.fromNullishOr((yield* members(organizationId)).find((found) => found.user.id === userId));
  });

  const memberById = Effect.fn("Organizations.memberById")(function* (
    organizationId: Session.OrganizationId,
    memberId: Organization.MemberId,
  ) {
    return Option.fromNullishOr((yield* members(organizationId)).find((found) => found.id === memberId));
  });

  const findTeams = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: TeamRow,
    execute: (organizationId) => sql`
      SELECT id, name, created_at AS "createdAt" FROM ${sql.literal(Live.teams)} t
      WHERE organization_id = ${organizationId} ORDER BY name, id
    `,
  });

  const findTeamMembers = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: TeamMemberRow,
    execute: (organizationId) => sql`
      SELECT tm.team_id AS "teamId", u.id, u.name, u.email, u.image
      FROM ${sql.literal(Live.teamMembers)} tm
      JOIN ${sql.literal(Live.teams)} t ON t.id = tm.team_id
      JOIN users u ON u.id = tm.user_id
      WHERE t.organization_id = ${organizationId}
      ORDER BY u.name, u.id
    `,
  });

  const findTeamsOf = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, userId: Session.UserId }),
    Result: TeamRefRow,
    execute: ({ organizationId, userId }) => sql`
      SELECT t.id, t.name
      FROM ${sql.literal(Live.teamMembers)} tm JOIN ${sql.literal(Live.teams)} t ON t.id = tm.team_id
      WHERE t.organization_id = ${organizationId} AND tm.user_id = ${userId}
      ORDER BY t.name, t.id
    `,
  });

  const teams = Effect.fn("Organizations.teams")(function* (organizationId: Session.OrganizationId) {
    const [rows, memberRows] = yield* Effect.all([findTeams(organizationId), findTeamMembers(organizationId)]);
    return rows.map((row): Team.Team => ({
      id: row.id,
      name: row.name,
      createdAt: row.createdAt,
      members: memberRows
        .filter((member) => member.teamId === row.id)
        .map((member) => ({ id: member.id, name: member.name, email: member.email, image: member.image })),
    }));
  });

  const team = Effect.fn("Organizations.team")(function* (organizationId: Session.OrganizationId, teamId: Team.TeamId) {
    return Option.fromNullishOr((yield* teams(organizationId)).find((found) => found.id === teamId));
  });

  const teamsOf = (organizationId: Session.OrganizationId, userId: Session.UserId) =>
    findTeamsOf({ organizationId, userId });

  return Organizations.of({
    user,
    membership,
    membershipIn,
    members,
    member,
    memberById,
    invitations,
    invitation,
    teams,
    team,
    teamsOf,
  });
});

export const layer: Layer.Layer<Organizations, never, SqlClient.SqlClient> = Layer.effect(Organizations, make());
