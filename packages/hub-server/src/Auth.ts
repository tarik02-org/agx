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
 * An OAuth grant records the client the user picked on the consent page as Better Auth's consent reference ID; the
 * tokens issued for it carry that reference (`oauth_access_tokens.reference_id`), which `HarnessAuth` reads back.
 */
import type * as Client from "@agx-hub/domain/Client";
import type * as OAuthConsent from "@agx-hub/domain/OAuthConsent";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as AuthConfig from "./AuthConfig.ts";
import * as Sha256 from "./Sha256.ts";

/**
 * Better Auth failed unexpectedly: it threw something other than a refusal, or answered a status that is not 4xx.
 * `status` is the HTTP status it answered with, when it did; `cause` is what it threw.
 */
export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
  operation: Schema.String,
  status: Schema.optional(Schema.Int),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `Auth ${this.operation} failed${status}`;
  }
}

/**
 * What a refusal of Better Auth carries: its HTTP status, its own description of it (user text), and the `APIError` it
 * threw.
 */
const refusal = {
  operation: Schema.String,
  status: Schema.Int,
  description: Schema.String,
  cause: Schema.Defect(),
};

/** Better Auth refused for want of a session (401). */
export class AuthUnauthorized extends Schema.TaggedError<AuthUnauthorized>()("AuthUnauthorized", refusal) {
  override get message(): string {
    return `Auth ${this.operation} refused (HTTP ${this.status})`;
  }
}

/** Better Auth refused the session's user (403). */
export class AuthForbidden extends Schema.TaggedError<AuthForbidden>()("AuthForbidden", refusal) {
  override get message(): string {
    return `Auth ${this.operation} refused (HTTP ${this.status})`;
  }
}

/** Better Auth refused the request with another 4xx status: something it names is missing, or the input is wrong. */
export class AuthRejected extends Schema.TaggedError<AuthRejected>()("AuthRejected", refusal) {
  override get message(): string {
    return `Auth ${this.operation} refused (HTTP ${this.status})`;
  }
}

/** Every refusal of Better Auth: a 4xx answer. */
export type AuthRefusal = AuthUnauthorized | AuthForbidden | AuthRejected;

/** Where Better Auth's routes live; the OAuth issuer is `<publicUrl>/api/auth`. */
export const basePath = "/api/auth";

/** Better Auth's password sign-up, the one route that creates a user from an address nobody vouched for. */
export const signUpPath = "/sign-up/email";

/** The path of the MCP endpoint, the one protected resource the authorization server issues tokens for. */
export const mcpPath = "/mcp";

/**
 * The scopes harnesses may ask for; access to `/mcp` itself needs none of them. What a session may do is its client's
 * to say (`Client.manage`), not a scope's.
 */
export const scopes = ["openid", "profile", "email", "offline_access"] as const;

export class Auth extends Context.Service<
  Auth,
  {
    /** The signed-in browser session the headers carry (the session cookie), if any. */
    readonly getSession: (
      headers: Headers.Headers,
    ) => Effect.Effect<Option.Option<Session.CurrentSession["Service"]>, AuthError | Schema.SchemaError>;
    readonly signInOptions: Session.SignInOptions;
    /** Answers the authorization server's consent page; binds the grant to `clientId` when accepted. */
    readonly consent: (
      headers: Headers.Headers,
      sessionId: string,
      decision: {
        readonly oauthQuery: string;
        readonly accept: boolean;
        readonly clientId: Client.ClientId | undefined;
      },
    ) => Effect.Effect<OAuthConsent.ConsentRedirect, AuthRefusal | AuthError | Schema.SchemaError>;
    readonly oauthClient: (
      headers: Headers.Headers,
      oauthClientId: string,
    ) => Effect.Effect<OAuthConsent.OAuthClientInfo, AuthRefusal | AuthError | Schema.SchemaError>;
    /** Invites `email` into `organizationId` as the session's user; Better Auth checks they may. */
    readonly invite: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly email: string; readonly role: Session.Role },
    ) => Effect.Effect<string, AuthRefusal | AuthError | Schema.SchemaError>;
    /**
     * Renews the pending invitation of `email` as the session's user, answering its ID: the same invitation with a new
     * expiry, or a new one when it had expired.
     */
    readonly resendInvitation: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly email: string; readonly role: Session.Role },
    ) => Effect.Effect<string, AuthRefusal | AuthError | Schema.SchemaError>;
    readonly cancelInvitation: (
      headers: Headers.Headers,
      invitationId: string,
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    /** Changes a member's role as the session's user; Better Auth checks they may (only owners touch owners). */
    readonly updateMemberRole: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly memberId: string; readonly role: Session.Role },
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    /** Removes a member, and them from the organization's teams, as the session's user; Better Auth checks they may. */
    readonly removeMember: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly memberId: string },
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    readonly acceptInvitation: (
      headers: Headers.Headers,
      invitationId: string,
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    /** Creates a team in `organizationId` as the session's user, answering its ID; Better Auth checks they may. */
    readonly createTeam: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly name: string },
    ) => Effect.Effect<Team.TeamId, AuthRefusal | AuthError | Schema.SchemaError>;
    /** Renames a team of `organizationId` as the session's user; Better Auth checks they may. */
    readonly updateTeam: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly teamId: string; readonly name: string },
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    /** Renames `organizationId` as the session's user; Better Auth checks they may. Its slug stays. */
    readonly updateOrganization: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly name: string },
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    readonly addTeamMember: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly teamId: string; readonly userId: string },
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    readonly removeTeamMember: (
      headers: Headers.Headers,
      request: { readonly organizationId: string; readonly teamId: string; readonly userId: string },
    ) => Effect.Effect<void, AuthRefusal | AuthError>;
    /** Better Auth's own routes, under `basePath`, and the authorization server's metadata documents. */
    readonly handler: (request: Request) => Promise<Response>;
    readonly authServerMetadata: (request: Request) => Promise<Response>;
    readonly openIdConfiguration: (request: Request) => Promise<Response>;
    /** The proxies whose `X-Forwarded-For` names the client of Better Auth's routes. */
    readonly trustedProxies: AuthConfig.AuthConfig["Service"]["trustedProxies"];
  }
>()("@agx-hub/server/Auth") {}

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
