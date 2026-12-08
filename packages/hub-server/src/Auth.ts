/**
 * Better Auth, wrapped: the one module that imports it. Users sign in with OpenID Connect providers, passkeys or an email
 * address and password (with an optional TOTP second factor), belong to organizations (owner, admin, member; invitations; teams), and harnesses get OAuth 2.1 access
 * tokens for `/mcp` through its authorization server, registering themselves with dynamic client registration.
 *
 * Better Auth keeps its tables in the deployment's database through `SqlKysely`, on the same `SqlClient` pool as the
 * rest of the server, and migrates them itself (`migrate`) before the Effect `Migrator` runs.
 *
 * Registration is by invitation only: a user is created only for an email with a pending invitation, or, once, for
 * `AGX_HUB_BOOTSTRAP_EMAIL` on a database without users, who becomes the owner of a new organization. agx hub sends no
 * email, so an address typed into the password sign-up proves nothing: that sign-up also needs the ID of the pending
 * invitation (from its link) for that address, or the bootstrap token on a database without users.
 *
 * An OAuth grant records the machine the user picked on the consent page as Better Auth's consent reference ID; the
 * tokens issued for it carry that reference (`oauth_access_tokens.reference_id`), which `HarnessAuth` reads back.
 */
import {
  oauthProvider,
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import type { Machine, OAuthConsent } from "@agx-hub/domain";
import { Resource, Session } from "@agx-hub/domain";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { organization } from "better-auth/plugins/organization";
import { twoFactor } from "better-auth/plugins/two-factor";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Migrator from "effect/sql/Migrator";
import * as Headers from "effect/http/Headers";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as AuthConfig from "./AuthConfig.ts";
import * as Database from "./Database.ts";
import * as Sha256 from "./Sha256.ts";
import * as SqlKysely from "./SqlKysely.ts";

/** Better Auth answered an error, or failed. `status` is the HTTP status it answered with, when it did. */
export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
  operation: Schema.String,
  status: Schema.optional(Schema.Int),
  description: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `Auth ${this.operation} failed${status}: ${this.description}`;
  }
}

/** Where Better Auth's routes live; the OAuth issuer is `<publicUrl>/api/auth`. */
export const basePath = "/api/auth";

/** The web pages the authorization server sends browsers to. */
export const signInPage = "/sign-in";
export const consentPage = "/consent";

/** Better Auth's password sign-up, the one route that creates a user from an address nobody vouched for. */
export const signUpPath = "/sign-up/email";

/** The path of the MCP endpoint, the one protected resource the authorization server issues tokens for. */
export const mcpPath = "/mcp";

/**
 * The scope that lets a harness manage agx hub: with it, `/mcp` also lists the management tools (`McpManagement`). The
 * consent page shows it, and the user may leave it out.
 */
export const manageScope = "agx-hub:manage";

/**
 * The scopes harnesses may ask for; access to `/mcp` itself needs none of them. A client that asks for none gets them
 * all, the management scope included, for the user to decide on the consent page.
 */
export const scopes = ["openid", "profile", "email", "offline_access", manageScope] as const;

const SessionUser = Schema.Struct({
  id: Session.UserId,
  name: Schema.String,
  email: Schema.String,
  image: Schema.optional(Schema.NullOr(Schema.String)),
});

const SessionResult = Schema.NullOr(
  Schema.Struct({
    session: Schema.Struct({ id: Schema.String }),
    user: SessionUser,
  }),
);

const RedirectResult = Schema.Struct({ url: Schema.String });

const PublicClient = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.optional(Schema.NullOr(Schema.String)),
  client_uri: Schema.optional(Schema.NullOr(Schema.String)),
  logo_uri: Schema.optional(Schema.NullOr(Schema.String)),
});

const InvitationResult = Schema.Struct({ id: Schema.String });

const TeamResult = Schema.Struct({ id: Schema.String });

const toWebHeaders = (headers: Headers.Headers): globalThis.Headers => {
  const web = new globalThis.Headers();
  for (const [name, value] of Object.entries(headers)) {
    web.set(name, value);
  }
  return web;
};

/** The parts of an error body Better Auth (and its OAuth endpoints) describe a failure with. */
const ErrorBody = Schema.Struct({
  message: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const describeApiError = (error: APIError): string => {
  const body = decodeErrorBody(error.body);
  const texts = [
    ...Option.match(body, {
      onNone: () => [],
      onSome: (found) => [found.message, found.error_description, found.error],
    }),
    error.message,
  ];
  return texts.find((text) => text !== undefined && text.length > 0) ?? String(error.status);
};

const toAuthError = (operation: string) => (cause: unknown) =>
  cause instanceof APIError
    ? new AuthError({ operation, status: cause.statusCode, description: describeApiError(cause), cause })
    : new AuthError({ operation, description: "Better Auth failed", cause });

const call = <A>(operation: string, promise: () => Promise<A>) =>
  Effect.tryPromise({ try: promise, catch: toAuthError(operation) });

export class Auth extends Context.Service<
  Auth,
  {
    /** The signed-in browser session the headers carry (the session cookie), if any. */
    readonly getSession: (
      headers: Headers.Headers,
    ) => Effect.Effect<Option.Option<Session.CurrentSession["Service"]>, AuthError | Schema.SchemaError>;
    readonly signInOptions: Session.SignInOptions;
    /** Answers the authorization server's consent page; binds the grant to `machineId` when accepted. */
    readonly consent: (
      headers: Headers.Headers,
      sessionId: string,
      decision: {
        readonly oauthQuery: string;
        readonly accept: boolean;
        readonly machineId: Machine.MachineId | undefined;
        /** The scopes the user grants, of those asked for; `undefined` grants every one asked for. */
        readonly scopes: ReadonlyArray<string> | undefined;
      },
    ) => Effect.Effect<OAuthConsent.ConsentRedirect, AuthError | Schema.SchemaError>;
    readonly oauthClient: (
      headers: Headers.Headers,
      clientId: string,
    ) => Effect.Effect<OAuthConsent.OAuthClientInfo, AuthError | Schema.SchemaError>;
    /** Invites `email` into `organizationId` as the session's user; Better Auth checks they may. */
    readonly invite: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly email: string; readonly role: Session.Role },
    ) => Effect.Effect<string, AuthError | Schema.SchemaError>;
    /**
     * Renews the pending invitation of `email` as the session's user, answering its ID: the same invitation with a new
     * expiry, or a new one when it had expired.
     */
    readonly resendInvitation: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly email: string; readonly role: Session.Role },
    ) => Effect.Effect<string, AuthError | Schema.SchemaError>;
    readonly cancelInvitation: (headers: Headers.Headers, invitationId: string) => Effect.Effect<void, AuthError>;
    /** Changes a member's role as the session's user; Better Auth checks they may (only owners touch owners). */
    readonly updateMemberRole: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly memberId: string; readonly role: Session.Role },
    ) => Effect.Effect<void, AuthError>;
    /** Removes a member, and them from the organization's teams, as the session's user; Better Auth checks they may. */
    readonly removeMember: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly memberId: string },
    ) => Effect.Effect<void, AuthError>;
    readonly acceptInvitation: (headers: Headers.Headers, invitationId: string) => Effect.Effect<void, AuthError>;
    /** Creates a team in `organizationId` as the session's user, answering its ID; Better Auth checks they may. */
    readonly createTeam: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly name: string },
    ) => Effect.Effect<string, AuthError | Schema.SchemaError>;
    /** Renames a team of `organizationId` as the session's user; Better Auth checks they may. */
    readonly updateTeam: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly teamId: string; readonly name: string },
    ) => Effect.Effect<void, AuthError>;
    /** Renames `organizationId` as the session's user; Better Auth checks they may. Its slug stays. */
    readonly updateOrganization: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly name: string },
    ) => Effect.Effect<void, AuthError>;
    readonly addTeamMember: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly teamId: string; readonly userId: string },
    ) => Effect.Effect<void, AuthError>;
    readonly removeTeamMember: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly teamId: string; readonly userId: string },
    ) => Effect.Effect<void, AuthError>;
    /** Better Auth's own routes, under `basePath`, and the authorization server's metadata documents. */
    readonly handler: (request: Request) => Promise<Response>;
    readonly authServerMetadata: (request: Request) => Promise<Response>;
    readonly openIdConfiguration: (request: Request) => Promise<Response>;
    /** The proxies whose `X-Forwarded-For` names the client of Better Auth's routes. */
    readonly trustedProxies: AuthConfig.AuthConfig["Service"]["trustedProxies"];
  }
>()("@agx-hub/server/Auth") {}

const countUsers = SqlClient.SqlClient.use((sql) =>
  Effect.map(sql<{ count: number }>`SELECT count(*)::int AS count FROM users`, ([row]) => row?.count ?? 0),
);

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/**
 * Whether `given` is `expected`, in time independent of both: their SHA-256 digests are compared byte by byte without
 * stopping early, so neither the token's contents nor its length leak through how long a refusal takes.
 */
export const tokenMatches = (expected: Redacted.Redacted<string>, given: string): boolean =>
  Mac.timingSafeEqual(sha256(Redacted.value(expected)), sha256(given));

const sha256 = (text: string) => {
  const hasher = Sha256.make();
  hasher.update(new TextEncoder().encode(text));
  return hasher.digest();
};

/** What a password sign-up carries besides Better Auth's own fields: what entitles the address to an account. */
const SignUpProof = Schema.Struct({
  email: Schema.String,
  invitationId: Schema.optional(Schema.String),
  bootstrapToken: Schema.optional(Schema.String),
});
type SignUpProof = typeof SignUpProof.Type;
const decodeSignUpProof = Schema.decodeUnknownOption(SignUpProof);

/** The Better Auth endpoint a database hook runs under, as far as admission looks at it. */
interface EndpointContext {
  readonly path?: string | undefined;
  readonly body?: unknown;
}

const isPasswordSignUp = (context: EndpointContext | null | undefined): context is EndpointContext =>
  context?.path === signUpPath;

/** Whether the sign-up carries the bootstrap token, for an address `AGX_HUB_BOOTSTRAP_EMAIL` (when set) allows. */
const bootstrapsWithToken = (config: AuthConfig.AuthConfig["Service"], proof: Option.Option<SignUpProof>): boolean =>
  Option.exists(
    proof,
    ({ bootstrapToken, email }) =>
      bootstrapToken !== undefined &&
      Option.exists(config.bootstrapToken, (token) => tokenMatches(token, bootstrapToken)) &&
      Option.match(config.bootstrapEmail, {
        onNone: () => true,
        onSome: (allowed) => allowed === normalizeEmail(email),
      }),
  );

/**
 * Whether a password sign-up may create its user: with the ID of a pending, unexpired invitation for its address, or
 * with the bootstrap token while there are no users. The address alone is not enough, since agx hub cannot check that
 * whoever typed it receives its mail.
 */
const passwordAdmission = Effect.fn("Auth.passwordAdmission")(function* (
  config: AuthConfig.AuthConfig["Service"],
  proof: Option.Option<SignUpProof>,
) {
  const sql = yield* SqlClient.SqlClient;
  if (Option.isNone(proof)) {
    return "refused" as const;
  }
  const { invitationId } = proof.value;
  if (invitationId !== undefined) {
    const invited = yield* sql`
      SELECT 1 FROM invitations
      WHERE id = ${invitationId} AND lower(email) = ${normalizeEmail(proof.value.email)}
        AND status = 'pending' AND expires_at > now()
    `;
    return invited.length > 0 ? ("invited" as const) : ("refused" as const);
  }
  return bootstrapsWithToken(config, proof) && (yield* countUsers) === 0
    ? ("bootstrap" as const)
    : ("refused" as const);
});

/**
 * Whether a user may be created for `email`: the bootstrap owner, or someone with a pending invitation, for an address a
 * provider vouches for. A password sign-up was admitted by `passwordAdmission` before its endpoint ran: Better Auth
 * creates its user inside a transaction, which holds the one connection PGlite has, so a query here would wait on it.
 */
const admission = Effect.fn("Auth.admission")(function* (
  config: AuthConfig.AuthConfig["Service"],
  email: string,
  context: EndpointContext | null | undefined,
) {
  if (isPasswordSignUp(context)) {
    return "password" as const;
  }
  const sql = yield* SqlClient.SqlClient;
  const normalized = normalizeEmail(email);
  if ((yield* countUsers) === 0 && Option.contains(config.bootstrapEmail, normalized)) {
    return "bootstrap" as const;
  }
  const invited = yield* sql`
    SELECT 1 FROM invitations
    WHERE lower(email) = ${normalized} AND status = 'pending' AND expires_at > now()
    LIMIT 1
  `;
  return invited.length > 0 ? ("invited" as const) : ("refused" as const);
});

/** Whether the user just created is the first owner, who gets the organization. */
const isBootstrapOwner = Effect.fn("Auth.isBootstrapOwner")(function* (
  config: AuthConfig.AuthConfig["Service"],
  email: string,
  context: EndpointContext | null | undefined,
) {
  const bootstrapping = isPasswordSignUp(context)
    ? bootstrapsWithToken(config, decodeSignUpProof(context.body))
    : Option.contains(config.bootstrapEmail, normalizeEmail(email));
  return bootstrapping && (yield* countUsers) === 1;
});

const invitationRequired = () =>
  new APIError("FORBIDDEN", {
    code: "invitation_required",
    message: "agx hub is invitation-only: ask an organization admin to invite this address",
  });

const invitationLinkRequired = () =>
  new APIError("FORBIDDEN", {
    code: "invitation_required",
    message: "agx hub is invitation-only: create your account from the invitation link you were sent",
  });

const SecondFactorBody = Schema.Struct({ code: Schema.NonEmptyString });
const decodeSecondFactorBody = Schema.decodeUnknownOption(SecondFactorBody);

/** TOTP codes are six digits; anything else is taken for a backup code. */
const isTotpCode = (code: string) => /^\d{6}$/.test(code);

/**
 * Takes `code` for `userId`, answering whether it was not taken yet. Kept two minutes, longer than Better Auth
 * accepts a code (its step and one on either side), so an overheard code cannot sign in a second time. A code is
 * taken before Better Auth checks it: a wrong one taken is no loss, and two requests cannot both take a right one.
 */
const takeTotpCode = Effect.fn("Auth.takeTotpCode")(function* (userId: string, code: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM used_totp_codes WHERE user_id = ${userId} AND expires_at < now()`;
  const taken = yield* sql`
    INSERT INTO used_totp_codes (user_id, code, expires_at) VALUES (${userId}, ${code}, now() + interval '2 minutes')
    ON CONFLICT DO NOTHING
    RETURNING code
  `;
  return taken.length > 0;
});

/** The user a pending second-factor sign-in is for, by the identifier its signed cookie holds. */
const pendingSignInUser = Effect.fn("Auth.pendingSignInUser")(function* (identifier: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ value: string }>`
    SELECT value FROM verifications WHERE identifier = ${identifier} AND expires_at > now()
  `;
  return Option.fromNullishOr(row?.value);
});

/** Whether `pathname` is one of Better Auth's organization or team routes, however its slashes are doubled. */
const isOrganizationRoute = (pathname: string): boolean => {
  const path = pathname.replaceAll(/\/{2,}/g, "/");
  const prefix = `${basePath}/organization`;
  return path === prefix || path.startsWith(`${prefix}/`);
};

const invalidCode = () => new APIError("UNAUTHORIZED", { code: "INVALID_CODE", message: "Invalid code" });

/**
 * Better Auth's models and fields under agx hub's naming, plural snake_case tables and snake_case columns like its own
 * tables. Fields whose name is one word already keep it.
 */
const names = {
  user: {
    modelName: "users",
    fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
  },
  session: {
    modelName: "sessions",
    fields: {
      expiresAt: "expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
      ipAddress: "ip_address",
      userAgent: "user_agent",
      userId: "user_id",
    },
  },
  account: {
    modelName: "accounts",
    fields: {
      accountId: "account_id",
      providerId: "provider_id",
      userId: "user_id",
      accessToken: "access_token",
      refreshToken: "refresh_token",
      idToken: "id_token",
      accessTokenExpiresAt: "access_token_expires_at",
      refreshTokenExpiresAt: "refresh_token_expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
  verification: {
    modelName: "verifications",
    fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
  },
  organization: {
    session: { fields: { activeOrganizationId: "active_organization_id", activeTeamId: "active_team_id" } },
    organization: { modelName: "organizations", fields: { createdAt: "created_at" } },
    member: {
      modelName: "members",
      fields: { organizationId: "organization_id", userId: "user_id", createdAt: "created_at" },
    },
    invitation: {
      modelName: "invitations",
      fields: {
        organizationId: "organization_id",
        teamId: "team_id",
        expiresAt: "expires_at",
        createdAt: "created_at",
        inviterId: "inviter_id",
      },
    },
    team: {
      modelName: "teams",
      fields: {
        organizationId: "organization_id",
        memberCount: "member_count",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    teamMember: {
      modelName: "team_members",
      fields: { teamId: "team_id", userId: "user_id", membershipKey: "membership_key", createdAt: "created_at" },
    },
  },
  twoFactor: {
    user: { fields: { twoFactorEnabled: "two_factor_enabled" } },
    twoFactor: {
      modelName: "two_factors",
      fields: {
        backupCodes: "backup_codes",
        userId: "user_id",
        failedVerificationCount: "failed_verification_count",
        lockedUntil: "locked_until",
      },
    },
  },
  passkey: {
    passkey: {
      modelName: "passkeys",
      fields: {
        publicKey: "public_key",
        userId: "user_id",
        credentialID: "credential_id",
        deviceType: "device_type",
        backedUp: "backed_up",
        createdAt: "created_at",
      },
    },
  },
  oauthProvider: {
    oauthClient: {
      modelName: "oauth_clients",
      fields: {
        clientId: "client_id",
        clientSecret: "client_secret",
        clientDiscoveryId: "client_discovery_id",
        skipConsent: "skip_consent",
        enableEndSession: "enable_end_session",
        subjectType: "subject_type",
        clientCredentialsScopes: "client_credentials_scopes",
        userId: "user_id",
        createdAt: "created_at",
        updatedAt: "updated_at",
        softwareId: "software_id",
        softwareVersion: "software_version",
        softwareStatement: "software_statement",
        redirectUris: "redirect_uris",
        postLogoutRedirectUris: "post_logout_redirect_uris",
        backchannelLogoutUri: "backchannel_logout_uri",
        backchannelLogoutSessionRequired: "backchannel_logout_session_required",
        tokenEndpointAuthMethod: "token_endpoint_auth_method",
        applicationType: "application_type",
        jwksUri: "jwks_uri",
        grantTypes: "grant_types",
        responseTypes: "response_types",
        requirePKCE: "require_pkce",
        dpopBoundAccessTokens: "dpop_bound_access_tokens",
        referenceId: "reference_id",
      },
    },
    oauthAccessToken: {
      modelName: "oauth_access_tokens",
      fields: {
        clientId: "client_id",
        sessionId: "session_id",
        userId: "user_id",
        referenceId: "reference_id",
        authorizationCodeId: "authorization_code_id",
        requestedUserInfoClaims: "requested_user_info_claims",
        refreshId: "refresh_id",
        expiresAt: "expires_at",
        createdAt: "created_at",
      },
    },
    oauthRefreshToken: {
      modelName: "oauth_refresh_tokens",
      fields: {
        clientId: "client_id",
        sessionId: "session_id",
        userId: "user_id",
        referenceId: "reference_id",
        authorizationCodeId: "authorization_code_id",
        requestedUserInfoClaims: "requested_user_info_claims",
        expiresAt: "expires_at",
        createdAt: "created_at",
        rotatedAt: "rotated_at",
        rotationReplayResponse: "rotation_replay_response",
        rotationReplayExpiresAt: "rotation_replay_expires_at",
        authTime: "auth_time",
      },
    },
    oauthConsent: {
      modelName: "oauth_consents",
      fields: {
        clientId: "client_id",
        userId: "user_id",
        referenceId: "reference_id",
        requestedUserInfoClaims: "requested_user_info_claims",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    oauthResource: {
      modelName: "oauth_resources",
      fields: {
        accessTokenTtl: "access_token_ttl",
        refreshTokenTtl: "refresh_token_ttl",
        signingAlgorithm: "signing_algorithm",
        signingKeyId: "signing_key_id",
        allowedScopes: "allowed_scopes",
        customClaims: "custom_claims",
        dpopBoundAccessTokensRequired: "dpop_bound_access_tokens_required",
        createdAt: "created_at",
        updatedAt: "updated_at",
        policyVersion: "policy_version",
      },
    },
    oauthClientResource: {
      modelName: "oauth_client_resources",
      fields: { clientId: "client_id", resourceId: "resource_id", createdAt: "created_at" },
    },
    oauthClientAssertion: { modelName: "oauth_client_assertions", fields: { expiresAt: "expires_at" } },
  },
} as const;

const makeOptions = (
  config: AuthConfig.AuthConfig["Service"],
  dialect: SqlKysely.Dialect,
  run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Promise<A>,
  pendingMachines: Map<string, string>,
  createOwnerOrganization: (userId: string) => Promise<void>,
  verifySecondFactor: (headers: globalThis.Headers | undefined, code: string) => Promise<void>,
) => {
  const origin = config.publicUrl.origin;
  const mcpUrl = `${origin}${mcpPath}`;
  // A provider vouches for the address it signs someone in with; linking by address is what lets an invited user sign
  // in with whichever configured provider has their address.
  const accountLinking = { enabled: true, trustedProviders: config.providers.map((provider) => provider.id) };
  const oauthOptions = {
    loginPage: signInPage,
    consentPage,
    scopes: [...scopes],
    // Opaque access tokens: `/mcp` is served by this process, which looks them up in the database.
    disableJwtPlugin: true,
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    // MCP clients register loopback redirect URIs without saying they are native apps.
    clientRegistrationDefaultApplicationType: "infer" as const,
    resources: [mcpUrl],
    clientRegistrationDefaultResources: [mcpUrl],
    // Every consent is given for a machine (see `consent`); the reference ID is what records it on the grant.
    postLogin: {
      page: consentPage,
      shouldRedirect: () => false,
      consentReferenceId: ({ session }: { readonly session: { readonly id: string } }) =>
        pendingMachines.get(session.id),
    },
    silenceWarnings: { oauthAuthServerConfig: true, openidConfig: true },
  };
  // agx hub's own checks on Better Auth's routes, before they run.
  const admissionPlugin = {
    id: "agx-hub-admission",
    // Requests over HTTP only: agx hub's API makes every organization and team change through `auth.api`, after its
    // own checks (an admin cannot rename the hub, nobody deletes or leaves it). Better Auth's HTTP routes for them would
    // skip those checks, so none answers: the web app calls none of them.
    onRequest: (request: Request) =>
      Promise.resolve(
        isOrganizationRoute(new URL(request.url).pathname)
          ? { response: new Response("Not Found", { status: 404 }) }
          : undefined,
      ),
    hooks: {
      before: [
        {
          // Refused before Better Auth looks the address up, so a sign-up without an invitation learns nothing of
          // which addresses have accounts. Every call of the endpoint, over HTTP or `auth.api`, runs this hook.
          matcher: (context: EndpointContext) => context.path === signUpPath,
          handler: createAuthMiddleware((context) =>
            run(passwordAdmission(config, decodeSignUpProof(context.body))).then((admitted) => {
              if (admitted === "refused") {
                throw invitationLinkRequired();
              }
            }),
          ),
        },
        {
          // Better Auth turns a second factor off with the password alone; a stolen password must not undo it.
          matcher: (context: EndpointContext) => context.path === "/two-factor/disable",
          handler: createAuthMiddleware((context) =>
            Option.match(decodeSecondFactorBody(context.body), {
              onNone: () =>
                Promise.reject(
                  new APIError("BAD_REQUEST", {
                    code: "two_factor_code_required",
                    message: "Enter a code from your authenticator app or a backup code",
                  }),
                ),
              onSome: ({ code }) => verifySecondFactor(context.headers, code),
            }),
          ),
        },
        {
          matcher: (context: EndpointContext) => context.path === "/two-factor/verify-totp",
          handler: createAuthMiddleware((context) => {
            const code = Option.getOrUndefined(Option.map(decodeSecondFactorBody(context.body), (body) => body.code));
            if (code === undefined) {
              return Promise.resolve();
            }
            // The user is the session's while setting TOTP up, and the pending sign-in's while signing in.
            const twoFactorCookie = context.context.createAuthCookie("two_factor").name;
            return getSessionFromCtx(context)
              .then((session) =>
                session === null
                  ? context
                      .getSignedCookie(twoFactorCookie, context.context.secret)
                      .then((identifier) =>
                        identifier === null || identifier === false
                          ? undefined
                          : run(pendingSignInUser(identifier)).then(Option.getOrUndefined),
                      )
                  : session.user.id,
              )
              .then((userId) =>
                userId === undefined
                  ? undefined
                  : run(takeTotpCode(userId, code)).then((fresh) => {
                      if (!fresh) {
                        throw invalidCode();
                      }
                    }),
              );
          }),
        },
      ],
    },
  };
  return {
    appName: "agx hub",
    baseURL: origin,
    basePath,
    secret: Redacted.value(config.secret),
    trustedOrigins: [origin, ...config.trustedOrigins],
    database: { dialect, type: "postgres" as const, transaction: true },
    user: names.user,
    session: names.session,
    verification: names.verification,
    emailAndPassword: {
      enabled: config.passwordAuth,
      minPasswordLength: Session.passwordLength.min,
      maxPasswordLength: Session.passwordLength.max,
      // There is no mail transport: no verification links and no password reset by mail.
      requireEmailVerification: false,
      autoSignIn: true,
    },
    // Sign-in, sign-up and second-factor routes get Better Auth's stricter per-route limits (a few requests per client
    // address every 10 seconds); in memory, so per replica. `routes` puts the address in `X-Forwarded-For`.
    rateLimit: { enabled: config.rateLimit },
    telemetry: { enabled: false },
    logger: {
      log: (level: "debug" | "info" | "success" | "warn" | "error", message: string) =>
        void run(
          Match.value(level).pipe(
            Match.when("error", () => Effect.logError(message)),
            Match.when("warn", () => Effect.logWarning(message)),
            Match.orElse(() => Effect.logDebug(message)),
          ),
        ),
    },
    account: { ...names.account, accountLinking },
    databaseHooks: {
      user: {
        create: {
          before: (user: { readonly email: string }, context: EndpointContext | null) =>
            run(admission(config, user.email, context)).then((admitted) => {
              if (admitted === "refused") {
                throw isPasswordSignUp(context) ? invitationLinkRequired() : invitationRequired();
              }
              return { data: { ...user, email: normalizeEmail(user.email) } };
            }),
          after: (user: { readonly id: string; readonly email: string }, context: EndpointContext | null) =>
            run(isBootstrapOwner(config, user.email, context)).then((owner) =>
              owner ? createOwnerOrganization(user.id) : undefined,
            ),
        },
      },
    },
    plugins: [
      admissionPlugin,
      // Asked for after a password sign-in only: passkeys and identity providers bring their own second factor.
      twoFactor({ issuer: "agx hub", schema: names.twoFactor }),
      organization({
        schema: names.organization,
        // One organization per hub: nobody creates another, and nobody deletes this one with everything in it.
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        // agx hub's teams are groups owners and admins make on purpose; the team Better Auth would create with each
        // organization, named after it, shows up on the Teams page as a team nobody made.
        teams: { enabled: true, defaultTeam: { enabled: false } },
        // Invitations are shared as links from the members page; there is no mail transport yet.
        invitationExpiresIn: 7 * 24 * 60 * 60,
      }),
      passkey({
        rpID: config.publicUrl.hostname,
        rpName: "agx hub",
        origin,
        schema: names.passkey,
      }),
      genericOAuth({
        config: config.providers.map((provider) => ({
          providerId: provider.id,
          name: provider.name,
          discoveryUrl: provider.discoveryUrl,
          clientId: provider.clientId,
          clientSecret: provider.clientSecret,
          scopes: [...(provider.scopes ?? ["openid", "profile", "email"])],
          pkce: true,
        })),
      }),
      oauthProvider({ ...oauthOptions, schema: names.oauthProvider }),
    ],
  };
};

export const make = Effect.fn("Auth.make")(function* () {
  const config = yield* AuthConfig.AuthConfig;
  const context = yield* Effect.context<SqlClient.SqlClient>();
  const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> =>
    Effect.runPromiseWith(context)(effect);
  const dialect = yield* SqlKysely.make();
  /** The machine each session is consenting for, set only while `consent` calls Better Auth. */
  const pendingMachines = new Map<string, string>();

  // Runs from a hook, after `auth` below exists.
  const createOwnerOrganization = (userId: string): Promise<void> =>
    run(
      Effect.tryPromise({
        try: () =>
          auth.api.createOrganization({
            body: { name: config.organizationName, slug: Resource.slugify(config.organizationName) || "org", userId },
          }),
        catch: toAuthError("createOrganization"),
      }).pipe(
        Effect.tap(() => Effect.logInfo("Bootstrapped the first owner and their organization")),
        Effect.asVoid,
      ),
    );

  // Runs from a hook, after `auth` below exists: checks a code of the session's user, rejecting with Better Auth's
  // error when it is wrong. A used backup code is spent.
  const verifySecondFactor = (headers: globalThis.Headers | undefined, code: string): Promise<void> =>
    (isTotpCode(code)
      ? auth.api.verifyTOTP({ headers: headers ?? new globalThis.Headers(), body: { code } })
      : auth.api.verifyBackupCode({
          headers: headers ?? new globalThis.Headers(),
          body: { code, disableSession: true },
        })
    ).then(() => undefined);

  const auth = betterAuth(
    makeOptions(config, dialect, run, pendingMachines, createOwnerOrganization, verifySecondFactor),
  );

  const getSession = Effect.fn("Auth.getSession")(function* (headers: Headers.Headers) {
    const result = yield* call("getSession", () => auth.api.getSession({ headers: toWebHeaders(headers) }));
    const decoded = yield* Schema.decodeEffect(SessionResult)(result);
    return Option.map(Option.fromNullishOr(decoded), ({ session, user }) => ({
      sessionId: session.id,
      user: { id: user.id, name: user.name, email: user.email, image: user.image ?? null },
    }));
  });

  const consent = Effect.fn("Auth.consent")(function* (
    headers: Headers.Headers,
    sessionId: string,
    decision: {
      readonly oauthQuery: string;
      readonly accept: boolean;
      readonly machineId: Machine.MachineId | undefined;
      readonly scopes: ReadonlyArray<string> | undefined;
    },
  ) {
    const answer = call("consent", () =>
      auth.api.oauth2Consent({
        headers: toWebHeaders(headers),
        body: {
          accept: decision.accept,
          oauth_query: decision.oauthQuery,
          scope: decision.scopes?.join(" "),
        },
      }),
    );
    const result = yield* decision.machineId === undefined
      ? answer
      : Effect.acquireUseRelease(
          Effect.sync(() => pendingMachines.set(sessionId, decision.machineId ?? "")),
          () => answer,
          () => Effect.sync(() => pendingMachines.delete(sessionId)),
        );
    const { url } = yield* Schema.decodeEffect(RedirectResult)(result);
    return { redirectUrl: url };
  });

  const oauthClient = Effect.fn("Auth.oauthClient")(function* (headers: Headers.Headers, clientId: string) {
    const result = yield* call("oauthClient", () =>
      auth.api.getOAuthClientPublic({ headers: toWebHeaders(headers), query: { client_id: clientId } }),
    );
    const client = yield* Schema.decodeEffect(PublicClient)(result);
    return {
      clientId: client.client_id,
      name: client.client_name ?? null,
      uri: client.client_uri ?? null,
      icon: client.logo_uri ?? null,
    };
  });

  const invite = Effect.fn("Auth.invite")(function* (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly email: string; readonly role: Session.Role },
  ) {
    const result = yield* call("invite", () =>
      auth.api.createInvitation({
        headers: toWebHeaders(headers),
        body: { email: request.email.trim().toLowerCase(), role: request.role, organizationId: request.organizationId },
      }),
    );
    return (yield* Schema.decodeEffect(InvitationResult)(result)).id;
  });

  const resendInvitation = Effect.fn("Auth.resendInvitation")(function* (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly email: string; readonly role: Session.Role },
  ) {
    const result = yield* call("resendInvitation", () =>
      auth.api.createInvitation({
        headers: toWebHeaders(headers),
        body: { email: request.email, role: request.role, organizationId: request.organizationId, resend: true },
      }),
    );
    return (yield* Schema.decodeEffect(InvitationResult)(result)).id;
  });

  const updateMemberRole = (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly memberId: string; readonly role: Session.Role },
  ) =>
    call("updateMemberRole", () =>
      auth.api.updateMemberRole({
        headers: toWebHeaders(headers),
        body: { memberId: request.memberId, role: request.role, organizationId: request.organizationId },
      }),
    ).pipe(Effect.asVoid);

  const removeMember = (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly memberId: string },
  ) =>
    call("removeMember", () =>
      auth.api.removeMember({
        headers: toWebHeaders(headers),
        body: { memberIdOrEmail: request.memberId, organizationId: request.organizationId },
      }),
    ).pipe(Effect.asVoid);

  const cancelInvitation = (headers: Headers.Headers, invitationId: string) =>
    call("cancelInvitation", () =>
      auth.api.cancelInvitation({ headers: toWebHeaders(headers), body: { invitationId } }),
    ).pipe(Effect.asVoid);

  const acceptInvitation = (headers: Headers.Headers, invitationId: string) =>
    call("acceptInvitation", () =>
      auth.api.acceptInvitation({ headers: toWebHeaders(headers), body: { invitationId } }),
    ).pipe(Effect.asVoid);

  const createTeam = Effect.fn("Auth.createTeam")(function* (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly name: string },
  ) {
    const result = yield* call("createTeam", () =>
      auth.api.createTeam({
        headers: toWebHeaders(headers),
        body: { name: request.name, organizationId: request.organizationId },
      }),
    );
    return (yield* Schema.decodeEffect(TeamResult)(result)).id;
  });

  const updateTeam = (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly teamId: string; readonly name: string },
  ) =>
    call("updateTeam", () =>
      auth.api.updateTeam({
        headers: toWebHeaders(headers),
        body: { teamId: request.teamId, data: { name: request.name, organizationId: request.organizationId } },
      }),
    ).pipe(Effect.asVoid);

  const updateOrganization = (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly name: string },
  ) =>
    call("updateOrganization", () =>
      auth.api.updateOrganization({
        headers: toWebHeaders(headers),
        body: { organizationId: request.organizationId, data: { name: request.name } },
      }),
    ).pipe(Effect.asVoid);

  const addTeamMember = (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly teamId: string; readonly userId: string },
  ) =>
    call("addTeamMember", () =>
      auth.api.addTeamMember({
        headers: toWebHeaders(headers),
        body: { teamId: request.teamId, userId: request.userId, organizationId: request.organizationId },
      }),
    ).pipe(Effect.asVoid);

  const removeTeamMember = (
    headers: Headers.Headers,
    request: { readonly organizationId: string; readonly teamId: string; readonly userId: string },
  ) =>
    call("removeTeamMember", () =>
      auth.api.removeTeamMember({
        headers: toWebHeaders(headers),
        body: { teamId: request.teamId, userId: request.userId, organizationId: request.organizationId },
      }),
    ).pipe(Effect.asVoid);

  return Auth.of({
    getSession,
    signInOptions: {
      providers: config.providers.map((provider) => ({ id: provider.id, name: provider.name })),
      passkey: true,
      password: config.passwordAuth,
    },
    consent,
    oauthClient,
    invite,
    resendInvitation,
    cancelInvitation,
    updateMemberRole,
    removeMember,
    acceptInvitation,
    createTeam,
    updateTeam,
    updateOrganization,
    addTeamMember,
    removeTeamMember,
    handler: (request) => auth.handler(request),
    authServerMetadata: oauthProviderAuthServerMetadata(auth),
    openIdConfiguration: oauthProviderOpenIdConfigMetadata(auth),
    trustedProxies: config.trustedProxies,
  });
});

/**
 * Creates or updates Better Auth's tables for the configured plugins, under agx hub's names (`names`); Better Auth
 * only adds tables and columns, so re-running it is safe.
 *
 * Replicas starting together would each find a table missing and create it, the later ones failing. They take turns
 * under a session-level advisory lock, on one reserved connection that every statement of the migration runs on: a
 * transaction-level lock cannot hold, since Better Auth commits as it goes.
 */
export const migrateTables = Effect.fn("Auth.migrateTables")(function* () {
  const config = yield* AuthConfig.AuthConfig;
  const sql = yield* SqlClient.SqlClient;
  const context = yield* Effect.context<SqlClient.SqlClient>();
  yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* sql.reserve;
      yield* Effect.acquireRelease(
        connection.executeRaw(`SELECT pg_advisory_lock(hashtext('agx-hub:auth-migrations'))`, []),
        () =>
          Effect.ignore(connection.executeRaw(`SELECT pg_advisory_unlock(hashtext('agx-hub:auth-migrations'))`, [])),
      );
      const dialect = yield* SqlKysely.make({ connection });
      const options = makeOptions(
        config,
        dialect,
        (effect) => Effect.runPromiseWith(context)(effect),
        new Map(),
        () => Promise.resolve(),
        () => Promise.resolve(),
      );
      yield* Effect.tryPromise({
        try: () => getMigrations(options).then((migrations) => migrations.runMigrations()),
        catch: toAuthError("migrate"),
      });
    }),
  ).pipe(Effect.catchTag("SqlError", (error) => Effect.fail(toAuthError("migrate")(error))));
});

/**
 * Migrates the whole database: Better Auth's tables, then the Effect migrations, which reference them. A database
 * migrated only partway before the migrations were squashed is refused first, before Better Auth adds tables next to
 * the ones it still has under their old names (`Database.ensureMigratable`).
 */
export const migrate = Effect.fn("Auth.migrate")(function* () {
  yield* Database.ensureMigratable;
  yield* migrateTables();
  yield* Database.migrate;
});

export const layer: Layer.Layer<Auth, never, AuthConfig.AuthConfig | SqlClient.SqlClient> = Layer.effect(Auth, make());

/**
 * Tells Better Auth the client's address as the only `X-Forwarded-For` entry, which it rate-limits by: the address the
 * request came from, or the one the trusted proxies forwarded (`xForwardedHeaders` runs first). An entry the client
 * sent itself never reaches it, so changing that header does not get anyone a fresh limit.
 */
const clientAddress = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest>,
) =>
  Effect.updateService(app, HttpServerRequest.HttpServerRequest, (request) =>
    request.modify({
      headers: Option.match(request.remoteAddress, {
        onNone: () => Headers.remove(request.headers, "x-forwarded-for"),
        onSome: (address) => Headers.set(request.headers, "x-forwarded-for", address),
      }),
    }),
  );

/** Better Auth's routes and the authorization server metadata, at the paths RFC 8414 and OIDC discovery expect. */
export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    yield* router.add(
      "*",
      "/api/auth/*",
      HttpEffect.fromWebHandler(auth.handler).pipe(
        clientAddress,
        HttpMiddleware.xForwardedHeaders({ trustedProxies: auth.trustedProxies }),
      ),
    );
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/api/auth",
    ] as const) {
      yield* router.add("GET", path, HttpEffect.fromWebHandler(auth.authServerMetadata));
    }
    for (const path of ["/.well-known/openid-configuration", "/.well-known/openid-configuration/api/auth"] as const) {
      yield* router.add("GET", path, HttpEffect.fromWebHandler(auth.openIdConfiguration));
    }
  }),
);

/** Runs `migrate` once when built, so a layer providing `SqlClient` through it hands out a migrated database. */
export const layerMigrations: Layer.Layer<
  never,
  AuthError | Migrator.MigrationError | SqlError.SqlError,
  AuthConfig.AuthConfig | SqlClient.SqlClient
> = Layer.effectDiscard(migrate());
