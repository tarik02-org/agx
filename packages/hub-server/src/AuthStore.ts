/**
 * Better Auth's tables (`users`, `organizations`, `members`, `invitations`, `teams`, `team_members`, `verifications`,
 * the `oauth_*` tables, …) as agx hub reads and writes them outside Better Auth, and the TOTP codes sign-ins took
 * (`used_totp_codes`). Changes Better Auth checks roles for go through `Auth`; this answers questions it has no API for
 * without a session, and runs its admission checks from inside its hooks.
 */
import type * as Organization from "@agx-hub/domain/Organization";
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Clients from "./Clients.ts";
import type * as Database from "./Database.ts";

/**
 * What an access token Better Auth's authorization server issued is for: the user, the OAuth client it was issued to
 * (with the name it registered with), and the agx hub client its grant is for, in that client's organization.
 */
export interface OAuthAccess {
  readonly userId: Session.UserId;
  readonly oauthClientId: string;
  readonly oauthClientName: string | null;
  readonly organizationId: Session.OrganizationId;
  readonly client: Clients.Settings;
}

/**
 * The OAuth grants of a user's client (its Better Auth reference ID, see `Auth`): every OAuth client's, or
 * `oauthClientId`'s.
 */
export interface OAuthGrants {
  readonly userId: string;
  readonly clientId: string;
  readonly oauthClientId?: string | undefined;
}

type Failure = Database.DatabaseError;

export class AuthStore extends Context.Service<
  AuthStore,
  {
    readonly countUsers: Effect.Effect<number, Failure>;
    readonly user: (userId: Session.UserId) => Effect.Effect<Option.Option<Session.User>, Failure>;
    /** The organization the user joined first, with their role in it. */
    readonly firstMembership: (userId: Session.UserId) => Effect.Effect<Option.Option<Session.Membership>, Failure>;
    readonly membershipIn: (membership: {
      readonly userId: Session.UserId;
      readonly organizationId: Session.OrganizationId;
    }) => Effect.Effect<Option.Option<Session.Membership>, Failure>;
    /** The organization's members, in the order they joined. */
    readonly members: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Organization.Member>, Failure>;
    /** Invitations not yet accepted, newest first. */
    readonly pendingInvitations: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Organization.Invitation>, Failure>;
    readonly invitation: (
      invitationId: Organization.InvitationId,
    ) => Effect.Effect<Option.Option<Organization.InvitationDetails>, Failure>;
    /** Whether `invitationId` is a pending, unexpired invitation for `email` (normalized). */
    readonly isInvitationFor: (invitation: {
      readonly invitationId: string;
      readonly email: string;
    }) => Effect.Effect<boolean, Failure>;
    /** Whether some pending, unexpired invitation is for `email` (normalized). */
    readonly isInvited: (email: string) => Effect.Effect<boolean, Failure>;
    /** The organization's teams with their members, by name. */
    readonly teams: (organizationId: Session.OrganizationId) => Effect.Effect<ReadonlyArray<Team.Team>, Failure>;
    /** The teams of the organization the user is a member of. */
    readonly teamsOf: (membership: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<ReadonlyArray<Selection.TeamRef>, Failure>;
    /**
     * The user a pending second-factor sign-in is for, by the identifier its signed cookie holds (Better Auth's
     * `verifications`).
     */
    readonly pendingSignInUser: (identifier: string) => Effect.Effect<Option.Option<string>, Failure>;
    /**
     * Takes `code` for `userId`, answering whether it was not taken yet; codes taken before that expired are
     * forgotten first. Kept two minutes, longer than Better Auth accepts a code (its step and one on either side).
     */
    readonly takeTotpCode: (taken: {
      readonly userId: string;
      readonly code: string;
    }) => Effect.Effect<boolean, Failure>;
    /**
     * An unexpired, unrevoked access token by its stored form (unpadded base64url SHA-256), whose grant's client still
     * exists.
     */
    readonly findAccessToken: (storedToken: string) => Effect.Effect<Option.Option<OAuthAccess>, Failure>;
    /** Deletes the access and refresh tokens of the grants. */
    readonly deleteOAuthTokens: (grants: OAuthGrants) => Effect.Effect<void, Failure>;
    /** Deletes the consents of the grants; answers how many. */
    readonly deleteOAuthConsents: (grants: OAuthGrants) => Effect.Effect<number, Failure>;
    /**
     * Deletes a team of the organization; its memberships, rules and shared credentials go with it by cascade. `false`
     * when there was no such team.
     */
    readonly deleteTeam: (team: {
      readonly organizationId: Session.OrganizationId;
      readonly teamId: Team.TeamId;
    }) => Effect.Effect<boolean, Failure>;
  }
>()("@agx-hub/server/AuthStore") {}
