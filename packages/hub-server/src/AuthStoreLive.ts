import * as Client from "@agx-hub/domain/Client";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Organization from "@agx-hub/domain/Organization";
import * as Session from "@agx-hub/domain/Session";
import * as Team from "@agx-hub/domain/Team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { AuthStore } from "./AuthStore.ts";
import type { OAuthAccess, OAuthGrants } from "./AuthStore.ts";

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
  memberCount: Schema.Int,
  teamCount: Schema.Int,
  pendingInvitationCount: Schema.Int,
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

const AccessTokenRow = Schema.Struct({
  user_id: Session.UserId,
  oauth_client_id: Schema.String,
  oauth_client_name: Schema.NullOr(Schema.String),
  organization_id: Session.OrganizationId,
  id: Client.ClientId,
  slug: Client.ClientSlug,
  name: Schema.String,
  signals: Schema.Array(ContextSignal.ContextSignal),
  tool_loading: Client.ToolLoading,
  manage: Schema.Boolean,
});

/** Rows of a statement that answers one row per match, to tell whether any matched. */
const Found = Schema.Struct({});

export const makeAuthStore = Effect.fn("makeAuthStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const countUsers = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ count: Schema.Int }),
    execute: () => sql`SELECT count(*)::int AS count FROM users`,
  })(undefined).pipe(
    Effect.map(([row]) => row?.count ?? 0),
    Database.failsAs("AuthStore.countUsers"),
    Effect.withSpan("AuthStore.countUsers"),
  );

  const findUser = SqlSchema.findOneOption({
    Request: Session.UserId,
    Result: UserRow,
    execute: (userId) => sql`SELECT id, name, email, image FROM users WHERE id = ${userId}`,
  });
  const user = Effect.fn("AuthStore.user")(function* (userId: Session.UserId) {
    return yield* findUser(userId);
  }, Database.failsAs("AuthStore.user"));

  const findFirstMembership = SqlSchema.findOneOption({
    Request: Session.UserId,
    Result: MembershipRow,
    execute: (userId) => sql`
      SELECT o.id, o.name, o.slug, m.role,
             (SELECT count(*)::int FROM members om WHERE om.organization_id = o.id) AS "memberCount",
             (SELECT count(*)::int FROM teams ot WHERE ot.organization_id = o.id) AS "teamCount",
             (SELECT count(*)::int FROM invitations oi WHERE oi.organization_id = o.id AND oi.status = 'pending')
               AS "pendingInvitationCount"
      FROM members m JOIN organizations o ON o.id = m.organization_id
      WHERE m.user_id = ${userId}
      ORDER BY m.created_at
      LIMIT 1
    `,
  });
  const firstMembership = Effect.fn("AuthStore.firstMembership")(function* (userId: Session.UserId) {
    return yield* findFirstMembership(userId);
  }, Database.failsAs("AuthStore.firstMembership"));

  const findMembershipIn = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, organizationId: Session.OrganizationId }),
    Result: MembershipRow,
    execute: ({ userId, organizationId }) => sql`
      SELECT o.id, o.name, o.slug, m.role,
             (SELECT count(*)::int FROM members om WHERE om.organization_id = o.id) AS "memberCount",
             (SELECT count(*)::int FROM teams ot WHERE ot.organization_id = o.id) AS "teamCount",
             (SELECT count(*)::int FROM invitations oi WHERE oi.organization_id = o.id AND oi.status = 'pending')
               AS "pendingInvitationCount"
      FROM members m JOIN organizations o ON o.id = m.organization_id
      WHERE m.user_id = ${userId} AND m.organization_id = ${organizationId}
    `,
  });
  const membershipIn = Effect.fn("AuthStore.membershipIn")(function* (membership: {
    readonly userId: Session.UserId;
    readonly organizationId: Session.OrganizationId;
  }) {
    return yield* findMembershipIn(membership);
  }, Database.failsAs("AuthStore.membershipIn"));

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
  const members = Effect.fn("AuthStore.members")(function* (organizationId: Session.OrganizationId) {
    const rows = yield* findMembers(organizationId);
    return rows.map((row): Organization.Member => ({
      id: row.id,
      role: row.role,
      createdAt: row.createdAt,
      user: { id: row.userId, name: row.name, email: row.email, image: row.image },
    }));
  }, Database.failsAs("AuthStore.members"));

  const findPendingInvitations = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: InvitationRow,
    execute: (organizationId) => sql`
      SELECT id, email, role, status, expires_at AS "expiresAt" FROM invitations
      WHERE organization_id = ${organizationId} AND status = 'pending'
      ORDER BY created_at DESC
    `,
  });
  const pendingInvitations = Effect.fn("AuthStore.pendingInvitations")(function* (
    organizationId: Session.OrganizationId,
  ) {
    return yield* findPendingInvitations(organizationId);
  }, Database.failsAs("AuthStore.pendingInvitations"));

  const findInvitation = SqlSchema.findOneOption({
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
  const invitation = Effect.fn("AuthStore.invitation")(function* (invitationId: Organization.InvitationId) {
    return yield* findInvitation(invitationId);
  }, Database.failsAs("AuthStore.invitation"));

  const findInvitationFor = SqlSchema.findAll({
    Request: Schema.Struct({ invitationId: Schema.String, email: Schema.String }),
    Result: Found,
    execute: ({ invitationId, email }) => sql`
      SELECT 1 FROM invitations
      WHERE id = ${invitationId} AND lower(email) = ${email}
        AND status = 'pending' AND expires_at > now()
    `,
  });
  const isInvitationFor = Effect.fn("AuthStore.isInvitationFor")(function* (invitation: {
    readonly invitationId: string;
    readonly email: string;
  }) {
    return (yield* findInvitationFor(invitation)).length > 0;
  }, Database.failsAs("AuthStore.isInvitationFor"));

  const findInvited = SqlSchema.findAll({
    Request: Schema.String,
    Result: Found,
    execute: (email) => sql`
      SELECT 1 FROM invitations
      WHERE lower(email) = ${email} AND status = 'pending' AND expires_at > now()
      LIMIT 1
    `,
  });
  const isInvited = Effect.fn("AuthStore.isInvited")(function* (email: string) {
    return (yield* findInvited(email)).length > 0;
  }, Database.failsAs("AuthStore.isInvited"));

  const findTeams = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: TeamRow,
    execute: (organizationId) => sql`
      SELECT id, name, created_at AS "createdAt" FROM teams t
      WHERE organization_id = ${organizationId} ORDER BY name, id
    `,
  });

  const findTeamMembers = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: TeamMemberRow,
    execute: (organizationId) => sql`
      SELECT tm.team_id AS "teamId", u.id, u.name, u.email, u.image
      FROM team_members tm
      JOIN teams t ON t.id = tm.team_id
      JOIN users u ON u.id = tm.user_id
      WHERE t.organization_id = ${organizationId}
      ORDER BY u.name, u.id
    `,
  });

  const teams = Effect.fn("AuthStore.teams")(function* (organizationId: Session.OrganizationId) {
    const [rows, memberRows] = yield* Effect.all([findTeams(organizationId), findTeamMembers(organizationId)]);
    return rows.map((row): Team.Team => ({
      id: row.id,
      name: row.name,
      createdAt: row.createdAt,
      members: memberRows
        .filter((member) => member.teamId === row.id)
        .map((member) => ({ id: member.id, name: member.name, email: member.email, image: member.image })),
    }));
  }, Database.failsAs("AuthStore.teams"));

  const findTeamsOf = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, userId: Session.UserId }),
    Result: TeamRefRow,
    execute: ({ organizationId, userId }) => sql`
      SELECT t.id, t.name
      FROM team_members tm JOIN teams t ON t.id = tm.team_id
      WHERE t.organization_id = ${organizationId} AND tm.user_id = ${userId}
      ORDER BY t.name, t.id
    `,
  });
  const teamsOf = Effect.fn("AuthStore.teamsOf")(function* (membership: {
    readonly organizationId: Session.OrganizationId;
    readonly userId: Session.UserId;
  }) {
    return yield* findTeamsOf(membership);
  }, Database.failsAs("AuthStore.teamsOf"));

  const findPendingSignIn = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ value: Schema.String }),
    execute: (identifier) => sql`
      SELECT value FROM verifications WHERE identifier = ${identifier} AND expires_at > now()
    `,
  });
  const pendingSignInUser = Effect.fn("AuthStore.pendingSignInUser")(function* (identifier: string) {
    return Option.map(yield* findPendingSignIn(identifier), (row) => row.value);
  }, Database.failsAs("AuthStore.pendingSignInUser"));

  const insertTotpCode = SqlSchema.findAll({
    Request: Schema.Struct({ userId: Schema.String, code: Schema.String }),
    Result: Schema.Struct({ code: Schema.String }),
    execute: ({ userId, code }) => sql`
      INSERT INTO used_totp_codes (user_id, code, expires_at) VALUES (${userId}, ${code}, now() + interval '2 minutes')
      ON CONFLICT DO NOTHING
      RETURNING code
    `,
  });
  const takeTotpCode = Effect.fn("AuthStore.takeTotpCode")(function* (taken: {
    readonly userId: string;
    readonly code: string;
  }) {
    yield* sql`DELETE FROM used_totp_codes WHERE user_id = ${taken.userId} AND expires_at < now()`;
    return (yield* insertTotpCode(taken)).length > 0;
  }, Database.failsAs("AuthStore.takeTotpCode"));

  /**
   * Better Auth stores opaque tokens as unpadded base64url SHA-256; the lookup reads its `oauth_access_tokens` table
   * directly, as this process is both the authorization and the resource server.
   */
  const findAccessTokenRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: AccessTokenRow,
    execute: (storedToken) => sql`
      SELECT t.user_id, t.client_id AS oauth_client_id, o.name AS oauth_client_name, c.organization_id, c.id, c.slug,
             c.name, c.signals, c.tool_loading, c.manage
      FROM oauth_access_tokens t
      JOIN clients c ON c.id = t.reference_id AND c.user_id = t.user_id
      LEFT JOIN oauth_clients o ON o.client_id = t.client_id
      WHERE t.token = ${storedToken} AND t.expires_at > now() AND t.revoked IS NULL
    `,
  });
  const findAccessToken = Effect.fn("AuthStore.findAccessToken")(function* (storedToken: string) {
    return Option.map(yield* findAccessTokenRow(storedToken), (row): OAuthAccess => ({
      userId: row.user_id,
      oauthClientId: row.oauth_client_id,
      oauthClientName: row.oauth_client_name,
      organizationId: row.organization_id,
      client: {
        id: row.id,
        slug: row.slug,
        name: row.name,
        signals: row.signals,
        toolLoading: row.tool_loading,
        manage: row.manage,
      },
    }));
  }, Database.failsAs("AuthStore.findAccessToken"));

  const ofGrants = ({ userId, clientId, oauthClientId }: OAuthGrants) =>
    sql`user_id = ${userId} AND reference_id = ${clientId} ${oauthClientId === undefined ? sql`` : sql`AND client_id = ${oauthClientId}`}`;

  const deleteOAuthTokens = Effect.fn("AuthStore.deleteOAuthTokens")(function* (grants: OAuthGrants) {
    yield* sql`DELETE FROM oauth_access_tokens WHERE ${ofGrants(grants)}`;
    yield* sql`DELETE FROM oauth_refresh_tokens WHERE ${ofGrants(grants)}`;
  }, Database.failsAs("AuthStore.deleteOAuthTokens"));

  const deleteConsents = SqlSchema.findAll({
    Request: Schema.Struct({
      userId: Schema.String,
      clientId: Schema.String,
      oauthClientId: Schema.optional(Schema.String),
    }),
    Result: Schema.Struct({ id: Schema.String }),
    execute: (grants) => sql`DELETE FROM oauth_consents WHERE ${ofGrants(grants)} RETURNING id`,
  });
  const deleteOAuthConsents = Effect.fn("AuthStore.deleteOAuthConsents")(function* (grants: OAuthGrants) {
    return (yield* deleteConsents(grants)).length;
  }, Database.failsAs("AuthStore.deleteOAuthConsents"));

  const deleteTeam = Effect.fn("AuthStore.deleteTeam")(function* (team: {
    readonly organizationId: Session.OrganizationId;
    readonly teamId: Team.TeamId;
  }) {
    const deleted = yield* sql`
      DELETE FROM teams
      WHERE organization_id = ${team.organizationId} AND id = ${team.teamId}
      RETURNING id
    `;
    return deleted.length > 0;
  }, Database.failsAs("AuthStore.deleteTeam"));

  return AuthStore.of({
    countUsers,
    user,
    firstMembership,
    membershipIn,
    members,
    pendingInvitations,
    invitation,
    isInvitationFor,
    isInvited,
    teams,
    teamsOf,
    pendingSignInUser,
    takeTotpCode,
    findAccessToken,
    deleteOAuthTokens,
    deleteOAuthConsents,
    deleteTeam,
  });
});

export const AuthStoreLive = Layer.effect(AuthStore, makeAuthStore());
