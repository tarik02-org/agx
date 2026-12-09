/**
 * The OAuth client side of MCP authorization over the SDK's helpers (`discoverOAuthServerInfo`, `registerClient`,
 * `startAuthorization`, `exchangeAuthorization`, `refreshAuthorization`), every request going through the `HttpClient`
 * in the context (`McpFetch`). Token revocation (RFC 7009) is agx hub's own: the SDK has none. Storing what these return
 * is the caller's business.
 */
import {
  checkResourceAllowed,
  discoverOAuthServerInfo,
  exchangeAuthorization,
  OAuthError,
  refreshAuthorization,
  registerClient,
  RegistrationRejectedError,
  resourceUrlFromServerUrl,
  startAuthorization,
} from "@modelcontextprotocol/client";
import type { OAuthClientInformationMixed, OAuthMetadata, OAuthTokens } from "@modelcontextprotocol/client";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as McpFetch from "./McpFetch.ts";

/** Which step of the OAuth dance failed. */
export const Step = Schema.Literals(["discovery", "registration", "authorization", "token", "refresh", "revocation"]);
export type Step = typeof Step.Type;

/** The error answer of an OAuth endpoint (RFC 6749 section 5.2). */
export const ErrorResponse = Schema.Struct({
  error: Schema.String,
  error_description: Schema.optional(Schema.String),
});
export type ErrorResponse = typeof ErrorResponse.Type;

export class McpOAuthError extends Schema.TaggedError<McpOAuthError>()("McpOAuthError", {
  step: Step,
  /** What the step worked against: the MCP server, the authorization server's issuer, or an endpoint. */
  url: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Int),
  /** The `error` code the authorization server answered, e.g. `invalid_grant`. */
  code: Schema.optional(Schema.String),
  /** What went wrong, for people: the server's `error_description`, or agx hub's own account. */
  description: Schema.String,
  /** The server's error answer, the failed exchange or body, or what the SDK threw (the SDK is the boundary). */
  cause: Schema.optional(
    Schema.Union([
      ErrorResponse,
      Schema.instanceOf(HttpClientError.HttpClientError),
      Schema.instanceOf(Schema.SchemaError),
      Schema.Defect(),
    ]),
  ),
}) {
  override get message(): string {
    const url = this.url === undefined ? "" : ` at ${this.url}`;
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `OAuth ${this.step} failed${url}${status}`;
  }

  /** The failure for people, in the authorization server's words where it gave any. */
  get summary(): string {
    const code = this.code === undefined ? "" : ` (${this.code})`;
    return `OAuth ${this.step} failed${code}: ${this.description}`;
  }
}

/** RFC 8414: the endpoints agx hub uses, and what it needs to know to use them. */
export const AuthorizationServer = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optional(Schema.String),
  /** RFC 7009; without one, removing a grant only forgets its tokens. */
  revocation_endpoint: Schema.optional(Schema.String),
  scopes_supported: Schema.optional(Schema.Array(Schema.String)),
  response_types_supported: Schema.optional(Schema.Array(Schema.String)),
  code_challenge_methods_supported: Schema.optional(Schema.Array(Schema.String)),
  token_endpoint_auth_methods_supported: Schema.optional(Schema.Array(Schema.String)),
  /** RFC 9207: whether the redirect back carries `iss`, which the code exchange then checks. */
  authorization_response_iss_parameter_supported: Schema.optional(Schema.Boolean),
});
export interface AuthorizationServer extends Schema.Schema.Type<typeof AuthorizationServer> {}

/** What discovery found for one MCP server. */
export const Discovery = Schema.Struct({
  authorizationServer: AuthorizationServer,
  /** The resource indicator to send: the server's, when it publishes protected resource metadata. */
  resource: Schema.NullOr(Schema.String),
  /** The scopes the resource (or else its authorization server) advertises. */
  scopesSupported: Schema.Array(Schema.String),
});
export interface Discovery extends Schema.Schema.Type<typeof Discovery> {}

/** How agx hub authenticates to the token endpoint as a client. */
export const AuthMethod = Schema.Literals(["none", "client_secret_basic", "client_secret_post"]);
export type AuthMethod = typeof AuthMethod.Type;

/** A client registration: dynamic, or entered by hand. */
export const Client = Schema.Struct({
  clientId: Schema.String,
  clientSecret: Schema.NullOr(Schema.String),
  authMethod: AuthMethod,
});
export interface Client extends Schema.Schema.Type<typeof Client> {}

/** A grant's tokens; `expiresAt` in epoch milliseconds. */
export const Tokens = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.Finite),
  scope: Schema.NullOr(Schema.String),
});
export interface Tokens extends Schema.Schema.Type<typeof Tokens> {}

/** The `resource_metadata` parameter of a `WWW-Authenticate: Bearer` challenge (RFC 9728 section 5.1). */
export const resourceMetadataOf = (challenge: string): Option.Option<string> =>
  Option.fromNullishOr(/resource_metadata="([^"]+)"/i.exec(challenge)?.[1]);

/** What the SDK threw for `step`, against `url`. */
const sdkFailure = (step: Step, url: string) => (cause: unknown) => {
  if (OAuthError.isInstance(cause)) {
    return new McpOAuthError({
      step,
      url,
      code: cause.code,
      description: cause.message,
      cause: { error: cause.code, error_description: cause.message },
    });
  }
  if (RegistrationRejectedError.isInstance(cause)) {
    return new McpOAuthError({ step, url, status: cause.status, description: cause.message, cause });
  }
  return new McpOAuthError({
    step,
    url,
    description: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
};

/** Runs one SDK helper for `step` against `url`, with a `fetch` over the `HttpClient` in the context. */
const sdk = <A>(step: Step, url: string, run: (fetch: McpFetch.Fetch) => Promise<A>) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const services = yield* Effect.context<never>();
    const fetch = McpFetch.fromHttpClient(client, services);
    return yield* Effect.tryPromise({ try: () => run(fetch), catch: sdkFailure(step, url) });
  });

const parseUrl = (step: Step, value: string) =>
  Effect.try({
    try: () => new URL(value),
    catch: (cause) => new McpOAuthError({ step, url: value, description: `Not a URL: ${value}`, cause }),
  });

/**
 * The protected resource metadata URL an unauthenticated request's 401 challenge names; any failure leaves discovery
 * to the well-known URLs.
 */
const challengedMetadataUrl = Effect.fn("McpOAuth.challengedMetadataUrl")(function* (serverUrl: URL) {
  const client = yield* HttpClient.HttpClient;
  return yield* client.post(serverUrl, { headers: { accept: "application/json, text/event-stream" } }).pipe(
    Effect.map((response) =>
      response.status === 401
        ? Headers.get(response.headers, "www-authenticate").pipe(
            Option.flatMap(resourceMetadataOf),
            Option.flatMap((url) => (URL.canParse(url) ? Option.some(new URL(url)) : Option.none())),
          )
        : Option.none<URL>(),
    ),
    Effect.orElseSucceed(() => Option.none<URL>()),
  );
});

const withMetadata = (server: AuthorizationServer): OAuthMetadata => ({
  issuer: server.issuer,
  authorization_endpoint: server.authorization_endpoint,
  token_endpoint: server.token_endpoint,
  registration_endpoint: server.registration_endpoint,
  revocation_endpoint: server.revocation_endpoint,
  scopes_supported: server.scopes_supported === undefined ? undefined : [...server.scopes_supported],
  // Required by RFC 8414; metadata stored before it was kept, or guessed, is taken to allow the code flow.
  response_types_supported: [...(server.response_types_supported ?? ["code"])],
  code_challenge_methods_supported:
    server.code_challenge_methods_supported === undefined ? undefined : [...server.code_challenge_methods_supported],
  token_endpoint_auth_methods_supported:
    server.token_endpoint_auth_methods_supported === undefined
      ? undefined
      : [...server.token_endpoint_auth_methods_supported],
  authorization_response_iss_parameter_supported: server.authorization_response_iss_parameter_supported,
});

/** What `discover` found, and whether the server published it rather than discovery guessing endpoints. */
export interface Discovered {
  readonly discovery: Discovery;
  /** Protected resource or authorization server metadata was there: a sign that the server does OAuth at all. */
  readonly published: boolean;
}

/**
 * Finds the authorization server of an MCP server. A server without protected resource metadata is taken to be its
 * own authorization server; one without metadata either gets the default endpoints of the 2025-03-26 revision.
 */
export const discover = Effect.fn("McpOAuth.discover")(function* (serverUrl: string) {
  const server = yield* parseUrl("discovery", serverUrl);
  const challenged = yield* challengedMetadataUrl(server);
  const info = yield* sdk("discovery", serverUrl, (fetchFn) =>
    discoverOAuthServerInfo(server, {
      ...Option.match(challenged, { onNone: () => ({}), onSome: (resourceMetadataUrl) => ({ resourceMetadataUrl }) }),
      fetchFn,
    }),
  );
  const resourceMetadata = info.resourceMetadata;
  // RFC 9728 section 3.3: metadata naming another resource could hand the server's tokens to someone else.
  if (
    resourceMetadata !== undefined &&
    (!URL.canParse(resourceMetadata.resource) ||
      !checkResourceAllowed({
        requestedResource: resourceUrlFromServerUrl(server),
        configuredResource: resourceMetadata.resource,
      }))
  ) {
    return yield* new McpOAuthError({
      step: "discovery",
      url: serverUrl,
      description: `The protected resource metadata is for ${resourceMetadata.resource}, not ${serverUrl}`,
    });
  }
  const metadata = info.authorizationServerMetadata;
  const issuer = new URL(info.authorizationServerUrl);
  const guessedIssuer = issuer.origin;
  const authorizationServer: AuthorizationServer =
    metadata === undefined
      ? {
          issuer: guessedIssuer,
          authorization_endpoint: `${guessedIssuer}/authorize`,
          token_endpoint: `${guessedIssuer}/token`,
          registration_endpoint: `${guessedIssuer}/register`,
        }
      : {
          issuer: metadata.issuer,
          authorization_endpoint: metadata.authorization_endpoint,
          token_endpoint: metadata.token_endpoint,
          registration_endpoint: metadata.registration_endpoint,
          revocation_endpoint: "revocation_endpoint" in metadata ? metadata.revocation_endpoint : undefined,
          scopes_supported: metadata.scopes_supported,
          response_types_supported: metadata.response_types_supported,
          code_challenge_methods_supported: metadata.code_challenge_methods_supported,
          token_endpoint_auth_methods_supported: metadata.token_endpoint_auth_methods_supported,
          authorization_response_iss_parameter_supported: metadata.authorization_response_iss_parameter_supported,
        };
  const methods = authorizationServer.code_challenge_methods_supported;
  if (methods !== undefined && !methods.includes("S256")) {
    return yield* new McpOAuthError({
      step: "discovery",
      url: authorizationServer.issuer,
      description: `${authorizationServer.issuer} does not support PKCE with S256`,
    });
  }
  const discovered: Discovered = {
    discovery: {
      authorizationServer,
      resource: resourceMetadata === undefined ? null : resourceMetadata.resource,
      scopesSupported: resourceMetadata?.scopes_supported ?? authorizationServer.scopes_supported ?? [],
    },
    published: resourceMetadata !== undefined || metadata !== undefined,
  };
  return discovered;
});

/** Registers agx hub as a public client of the authorization server, for one redirect URI (RFC 7591). */
export const register = Effect.fn("McpOAuth.register")(function* (
  discovery: Discovery,
  options: { readonly redirectUri: string; readonly clientName: string; readonly scope: string },
) {
  const server = discovery.authorizationServer;
  if (server.registration_endpoint === undefined) {
    return yield* new McpOAuthError({
      step: "registration",
      url: server.issuer,
      description: `${server.issuer} does not register clients dynamically; enter a client ID`,
    });
  }
  const registered = yield* sdk("registration", server.registration_endpoint, (fetchFn) =>
    registerClient(server.issuer, {
      metadata: withMetadata(server),
      clientMetadata: {
        client_name: options.clientName,
        redirect_uris: [options.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      ...scoped(options.scope),
      fetchFn,
    }),
  );
  const secret = registered.client_secret ?? null;
  const method = registered.token_endpoint_auth_method;
  const client: Client = {
    clientId: registered.client_id,
    clientSecret: secret,
    authMethod:
      secret === null
        ? "none"
        : method === "client_secret_post" || method === "client_secret_basic"
          ? method
          : "client_secret_basic",
  };
  return client;
});

/** A static client: confidential when it has a secret, authenticating the way the server prefers. */
export const staticClient = (discovery: Discovery, clientId: string, clientSecret: string | null): Client => {
  const methods = discovery.authorizationServer.token_endpoint_auth_methods_supported;
  return {
    clientId,
    clientSecret,
    authMethod:
      clientSecret === null
        ? "none"
        : methods !== undefined && !methods.includes("client_secret_basic") && methods.includes("client_secret_post")
          ? "client_secret_post"
          : "client_secret_basic",
  };
};

const scoped = (scope: string) => (scope === "" ? {} : { scope });
const resourceOf = (discovery: Discovery) => (discovery.resource === null ? {} : { resource: discovery.resource });

const clientInformation = (client: Client): OAuthClientInformationMixed =>
  client.clientSecret === null
    ? { client_id: client.clientId, token_endpoint_auth_method: client.authMethod }
    : { client_id: client.clientId, client_secret: client.clientSecret, token_endpoint_auth_method: client.authMethod };

/** The scopes to ask for: the configured ones, else what the server advertises. */
export const scopeFor = (configured: string, discovery: Discovery): string =>
  configured.trim() !== "" ? configured.trim() : discovery.scopesSupported.join(" ");

/** Where to send the browser to sign in, and the PKCE verifier to exchange its code with. */
export const startSignIn = (options: {
  readonly discovery: Discovery;
  readonly client: Client;
  readonly redirectUri: string;
  readonly scope: string;
  readonly state: string;
}) =>
  Effect.tryPromise({
    try: () =>
      startAuthorization(options.discovery.authorizationServer.issuer, {
        metadata: withMetadata(options.discovery.authorizationServer),
        clientInformation: clientInformation(options.client),
        redirectUrl: options.redirectUri,
        ...scoped(options.scope),
        state: options.state,
        ...resourceOf(options.discovery),
      }),
    catch: sdkFailure("authorization", options.discovery.authorizationServer.authorization_endpoint),
  }).pipe(
    Effect.map(({ authorizationUrl, codeVerifier }) => ({
      authorizationUrl: authorizationUrl.toString(),
      verifier: codeVerifier,
    })),
  );

const tokensOf = Effect.fnUntraced(function* (step: Step, url: string, answer: OAuthTokens) {
  if (answer.token_type.toLowerCase() !== "bearer") {
    return yield* new McpOAuthError({ step, url, description: `Unsupported token type ${answer.token_type}` });
  }
  const now = yield* Clock.currentTimeMillis;
  const tokens: Tokens = {
    accessToken: answer.access_token,
    refreshToken: answer.refresh_token ?? null,
    expiresAt: answer.expires_in === undefined ? null : now + answer.expires_in * 1000,
    scope: answer.scope ?? null,
  };
  return tokens;
});

/** Exchanges the authorization code the provider redirected back with, checking its `iss` (RFC 9207). */
export const exchangeCode = Effect.fn("McpOAuth.exchangeCode")(function* (options: {
  readonly discovery: Discovery;
  readonly client: Client;
  readonly code: string;
  readonly iss: string | undefined;
  readonly verifier: string;
  readonly redirectUri: string;
}) {
  const server = options.discovery.authorizationServer;
  const answer = yield* sdk("token", server.token_endpoint, (fetchFn) => {
    const request: Parameters<typeof exchangeAuthorization>[1] = {
      metadata: withMetadata(server),
      clientInformation: clientInformation(options.client),
      authorizationCode: options.code,
      codeVerifier: options.verifier,
      redirectUri: options.redirectUri,
      ...resourceOf(options.discovery),
      fetchFn,
    };
    if (options.iss !== undefined) {
      request.iss = options.iss;
    }
    return exchangeAuthorization(server.issuer, request);
  });
  return yield* tokensOf("token", server.token_endpoint, answer);
});

/** Trades a refresh token for new tokens; a server that rotates nothing keeps the old refresh token. */
export const refresh = Effect.fn("McpOAuth.refresh")(function* (
  discovery: Discovery,
  client: Client,
  refreshToken: string,
) {
  const server = discovery.authorizationServer;
  const answer = yield* sdk("refresh", server.token_endpoint, (fetchFn) =>
    refreshAuthorization(server.issuer, {
      metadata: withMetadata(server),
      clientInformation: clientInformation(client),
      refreshToken,
      ...resourceOf(discovery),
      fetchFn,
    }),
  );
  return yield* tokensOf("refresh", server.token_endpoint, answer);
});

/** What a revoked token is, as RFC 7009's `token_type_hint` names it. */
export type TokenTypeHint = "access_token" | "refresh_token";

// RFC 6749 section 2.3.1: the client ID and secret are form-encoded before they go into the basic credentials.
const formEncode = (value: string) => encodeURIComponent(value).replaceAll("%20", "+");

/**
 * Revokes a token at the authorization server (RFC 7009), authenticating as the client like the token endpoint;
 * `false` when the server advertises no revocation endpoint. An unknown or already invalid token answers 200 too.
 */
export const revoke = Effect.fn("McpOAuth.revoke")(function* (
  discovery: Discovery,
  client: Client,
  token: string,
  hint: TokenTypeHint,
) {
  const endpoint = discovery.authorizationServer.revocation_endpoint;
  if (endpoint === undefined) {
    return false;
  }
  const http = yield* HttpClient.HttpClient;
  const secret = client.clientSecret;
  const body: Array<readonly [string, string]> = [
    ["token", token],
    ["token_type_hint", hint],
  ];
  if (client.authMethod !== "client_secret_basic") {
    body.push(["client_id", client.clientId]);
  }
  if (client.authMethod === "client_secret_post" && secret !== null) {
    body.push(["client_secret", secret]);
  }
  const base = HttpClientRequest.post(endpoint).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.bodyUrlParams(body),
  );
  const request =
    client.authMethod === "client_secret_basic" && secret !== null
      ? HttpClientRequest.basicAuth(base, formEncode(client.clientId), formEncode(secret))
      : base;
  const response = yield* http.execute(request).pipe(
    Effect.mapError(
      (cause) =>
        new McpOAuthError({
          step: "revocation",
          url: endpoint,
          description: `Cannot reach ${endpoint}: ${cause.message}`,
          cause,
        }),
    ),
  );
  if (response.status === 200) {
    return true;
  }
  const status = response.status;
  // A refusal without an RFC 6749 error body is still a refusal; its status says what there is to say.
  const answer = yield* HttpClientResponse.schemaBodyJson(ErrorResponse)(response).pipe(Effect.result);
  return yield* Result.match(answer, {
    onFailure: (cause) =>
      new McpOAuthError({ step: "revocation", url: endpoint, status, description: `HTTP ${status}`, cause }),
    onSuccess: (error) =>
      new McpOAuthError({
        step: "revocation",
        url: endpoint,
        status,
        code: error.error,
        description: error.error_description ?? error.error,
        cause: error,
      }),
  });
});

/** Whether tokens are expired, or will be within `skewMillis`; tokens without an expiry never are. */
export const isExpired = (tokens: Tokens, now: number, skewMillis = 60_000): boolean =>
  tokens.expiresAt !== null && tokens.expiresAt - skewMillis <= now;
