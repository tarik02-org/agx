import {
  oauthProvider,
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import type * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Team from "@agx-hub/domain/Team";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { organization } from "better-auth/plugins/organization";
import { twoFactor } from "better-auth/plugins/two-factor";
import type { Dialect } from "kysely";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Migrator from "effect/sql/Migrator";
import type * as Headers from "effect/http/Headers";
import type { AuthRefusal } from "./Auth.ts";
import * as AuthConfig from "./AuthConfig.ts";
import { AuthStore } from "./AuthStore.ts";
import { AuthStoreLive } from "./AuthStoreLive.ts";
import * as AuthTables from "./AuthTables.ts";
import * as Database from "./Database.ts";
import * as SqlKysely from "./SqlKysely.ts";
import {
  Auth,
  AuthError,
  AuthForbidden,
  AuthRejected,
  AuthUnauthorized,
  basePath,
  mcpPath,
  scopes,
  signUpPath,
  tokenMatches,
} from "./Auth.ts";

/** The web pages the authorization server sends browsers to. */
export const signInPage = "/sign-in";
export const consentPage = "/consent";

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

const TeamResult = Schema.Struct({ id: Team.TeamId });

const decodeSessionResult = Schema.decodeEffect(SessionResult);
const decodeRedirectResult = Schema.decodeEffect(RedirectResult);
const decodePublicClient = Schema.decodeEffect(PublicClient);
const decodeInvitationResult = Schema.decodeEffect(InvitationResult);
const decodeTeamResult = Schema.decodeEffect(TeamResult);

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

/** What Better Auth threw: a refusal when it answered 4xx, else a failure nobody's request explains. */
const toAuthFailure =
  (operation: string) =>
  (cause: unknown): AuthRefusal | AuthError => {
    if (!(cause instanceof APIError)) {
      return new AuthError({ operation, cause });
    }
    const status = cause.statusCode;
    if (status < 400 || status >= 500) {
      return new AuthError({ operation, status, cause });
    }
    const refusal = { operation, status, description: describeApiError(cause), cause };
    return Match.value(status).pipe(
      Match.when(401, (): AuthRefusal => new AuthUnauthorized(refusal)),
      Match.when(403, () => new AuthForbidden(refusal)),
      Match.orElse(() => new AuthRejected(refusal)),
    );
  };

const call = <A>(operation: string, promise: () => Promise<A>) =>
  Effect.tryPromise({ try: promise, catch: toAuthFailure(operation) });

/** A refusal from an operation Better Auth has no reason to refuse. */
const unexpectedRefusal = (refusal: AuthRefusal) =>
  Effect.fail(new AuthError({ operation: refusal.operation, status: refusal.status, cause: refusal }));

const countUsers = AuthStore.use((store) => store.countUsers);

const normalizeEmail = (email: string) => email.trim().toLowerCase();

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
  if (Option.isNone(proof)) {
    return "refused" as const;
  }
  const { invitationId } = proof.value;
  if (invitationId !== undefined) {
    const invited = yield* (yield* AuthStore).isInvitationFor({
      invitationId,
      email: normalizeEmail(proof.value.email),
    });
    return invited ? ("invited" as const) : ("refused" as const);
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
  const normalized = normalizeEmail(email);
  if ((yield* countUsers) === 0 && Option.contains(config.bootstrapEmail, normalized)) {
    return "bootstrap" as const;
  }
  const invited = yield* (yield* AuthStore).isInvited(normalized);
  return invited ? ("invited" as const) : ("refused" as const);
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
 * Takes `code` for `userId`, answering whether it was not taken yet, so an overheard code cannot sign in a second
 * time. A code is taken before Better Auth checks it: a wrong one taken is no loss, and two requests cannot both take a
 * right one.
 */
const takeTotpCode = (userId: string, code: string) => AuthStore.use((store) => store.takeTotpCode({ userId, code }));

/** The user a pending second-factor sign-in is for, by the identifier its signed cookie holds. */
const pendingSignInUser = (identifier: string) => AuthStore.use((store) => store.pendingSignInUser(identifier));

/** Whether `pathname` is one of Better Auth's organization or team routes, however its slashes are doubled. */
const isOrganizationRoute = (pathname: string): boolean => {
  const path = pathname.replaceAll(/\/{2,}/g, "/");
  const prefix = `${basePath}/organization`;
  return path === prefix || path.startsWith(`${prefix}/`);
};

const invalidCode = () => new APIError("UNAUTHORIZED", { code: "INVALID_CODE", message: "Invalid code" });

const makeOptions = (
  config: AuthConfig.AuthConfig["Service"],
  dialect: Dialect,
  run: <A, E>(effect: Effect.Effect<A, E, AuthStore>) => Promise<A>,
  pendingClients: Map<string, string>,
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
    // Every consent is given for a client (see `consent`); the reference ID is what records it on the grant.
    postLogin: {
      page: consentPage,
      shouldRedirect: () => false,
      consentReferenceId: ({ session }: { readonly session: { readonly id: string } }) =>
        pendingClients.get(session.id),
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
    user: AuthTables.names.user,
    session: AuthTables.names.session,
    verification: AuthTables.names.verification,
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
    account: { ...AuthTables.names.account, accountLinking },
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
      twoFactor({ issuer: "agx hub", schema: AuthTables.names.twoFactor }),
      organization({
        schema: AuthTables.names.organization,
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
        schema: AuthTables.names.passkey,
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
      oauthProvider({ ...oauthOptions, schema: AuthTables.names.oauthProvider }),
    ],
  };
};

export const makeAuth = Effect.fn("makeAuth")(function* () {
  const config = yield* AuthConfig.AuthConfig;
  const context = yield* Effect.context<AuthStore>();
  const run = <A, E>(effect: Effect.Effect<A, E, AuthStore>): Promise<A> => Effect.runPromiseWith(context)(effect);
  const dialect = yield* SqlKysely.makeDialect();
  /** The client each session is consenting for, set only while `consent` calls Better Auth. */
  const pendingClients = new Map<string, string>();

  // Runs from a hook, after `auth` below exists.
  const createOwnerOrganization = (userId: string): Promise<void> =>
    run(
      Effect.tryPromise({
        try: () =>
          auth.api.createOrganization({
            body: { name: config.organizationName, slug: Resource.slugify(config.organizationName) || "org", userId },
          }),
        catch: toAuthFailure("createOrganization"),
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
    makeOptions(config, dialect, run, pendingClients, createOwnerOrganization, verifySecondFactor),
  );

  const getSession = Effect.fn("Auth.getSession")(function* (headers: Headers.Headers) {
    // Better Auth answers no session rather than refusing; a refusal here is it failing.
    const result = yield* call("getSession", () => auth.api.getSession({ headers: toWebHeaders(headers) })).pipe(
      Effect.catchTags({
        AuthUnauthorized: unexpectedRefusal,
        AuthForbidden: unexpectedRefusal,
        AuthRejected: unexpectedRefusal,
      }),
    );
    const decoded = yield* decodeSessionResult(result);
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
      readonly clientId: Client.ClientId | undefined;
    },
  ) {
    const answer = call("consent", () =>
      auth.api.oauth2Consent({
        headers: toWebHeaders(headers),
        body: {
          accept: decision.accept,
          oauth_query: decision.oauthQuery,
        },
      }),
    );
    const { clientId } = decision;
    const result = yield* clientId === undefined
      ? answer
      : Effect.acquireUseRelease(
          Effect.sync(() => pendingClients.set(sessionId, clientId)),
          () => answer,
          () => Effect.sync(() => pendingClients.delete(sessionId)),
        );
    const { url } = yield* decodeRedirectResult(result);
    return { redirectUrl: url };
  });

  const oauthClient = Effect.fn("Auth.oauthClient")(function* (headers: Headers.Headers, oauthClientId: string) {
    const result = yield* call("oauthClient", () =>
      auth.api.getOAuthClientPublic({ headers: toWebHeaders(headers), query: { client_id: oauthClientId } }),
    );
    const client = yield* decodePublicClient(result);
    return {
      oauthClientId: client.client_id,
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
    return (yield* decodeInvitationResult(result)).id;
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
    return (yield* decodeInvitationResult(result)).id;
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
    return (yield* decodeTeamResult(result)).id;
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
  yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* sql.reserve;
      // Better Auth runs no hook while it migrates; its options still need a runner for them.
      const context = yield* Layer.build(AuthStoreLive);
      yield* Effect.acquireRelease(
        connection.executeRaw(`SELECT pg_advisory_lock(hashtext('agx-hub:auth-migrations'))`, []),
        () =>
          Effect.ignore(connection.executeRaw(`SELECT pg_advisory_unlock(hashtext('agx-hub:auth-migrations'))`, [])),
      );
      const dialect = yield* SqlKysely.makeDialect({ connection });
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
        catch: (cause) => new AuthError({ operation: "migrate", cause }),
      });
    }),
  );
});

/** Migrates the whole database: Better Auth's tables, then the Effect migrations, which reference them. */
export const migrate = Effect.fn("Auth.migrate")(function* () {
  yield* migrateTables();
  yield* Database.migrate;
});

export const AuthLive: Layer.Layer<Auth, never, AuthConfig.AuthConfig | SqlClient.SqlClient> = Layer.effect(
  Auth,
  makeAuth(),
).pipe(Layer.provide(AuthStoreLive));

/** Runs `migrate` once when built, so a layer providing `SqlClient` through it hands out a migrated database. */
export const layerMigrations: Layer.Layer<
  never,
  AuthError | Migrator.MigrationError | SqlError.SqlError,
  AuthConfig.AuthConfig | SqlClient.SqlClient
> = Layer.effectDiscard(migrate());
