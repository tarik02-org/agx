import * as Credential from "@agx-hub/domain/Credential";
import type * as Session from "@agx-hub/domain/Session";
import type * as Resource from "@agx-hub/domain/Resource";
import { McpHttp } from "@agx-hub/mcp/McpHttp";
import * as McpOAuth from "@agx-hub/mcp/McpOAuth";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as AuthConfig from "./AuthConfig.ts";
import * as CredentialStore from "./CredentialStore.ts";
import * as Encryption from "./Encryption.ts";
import * as NetworkGuard from "./NetworkGuard.ts";
import * as RandomId from "./RandomId.ts";
import * as Transactions from "./Transactions.ts";
import * as UpstreamOAuthStore from "./UpstreamOAuthStore.ts";
import { UpstreamSignIn, UpstreamUnauthorized, callbackPath } from "./UpstreamSignIn.ts";

/** How long an OAuth sign-in may take between starting it and the provider redirecting back. */
const flowLifetimeMillis = 10 * 60 * 1000;

/** How long a refresh may wait for the token endpoint, holding its credential's row lock (`refreshGrant`). */
const refreshTimeoutMillis = 30 * 1000;
/** How long a refresh waits for another one's row lock: past the holder's own bound, so it rarely gives up. */
const refreshLockTimeoutMillis = refreshTimeoutMillis + 15 * 1000;

/**
 * Whether the authorization server refused the client itself (RFC 6749 sections 4.1.2.1 and 5.2): a registration it
 * forgot, revoked or no longer lets use the grant. The authorization endpoint's list has no `invalid_client`, but
 * servers that redirect an unknown client's error back send it.
 */
const clientIsGone = (code: string | null | undefined) => code === "invalid_client" || code === "unauthorized_client";

/** A refresh's answer: new tokens, or why the grant was refused. */
type Refreshed =
  | { readonly refused: null; readonly tokens: McpOAuth.Tokens }
  | { readonly refused: string; readonly tokens: null };

const staleClientMessage = "The provider no longer accepts agx hub's client registration; connect again";

/** How long revoking one token of a removed credential may take. */
const revocationTimeoutMillis = 10 * 1000;

/** What a refresh under the row lock decided; a refusal is reported once its disconnection has committed. */
const RefreshOutcome = Schema.TaggedUnion({
  Token: { accessToken: Schema.String },
  Refused: { message: Schema.String },
});

/** An OAuth sign-in in progress, sealed under its `state`. */
const Flow = Schema.Struct({
  verifier: Schema.String,
  redirectUri: Schema.String,
  client: McpOAuth.Client,
  discovery: McpOAuth.Discovery,
  /** The page of agx hub the sign-in started from, to send the browser back to. */
  returnTo: Schema.NullOr(Schema.String),
});
const FlowJson = Schema.fromJsonString(Flow);
const encodeFlowJson = Schema.encodeEffect(FlowJson);
const decodeFlowJson = Schema.decodeEffect(FlowJson);

const flowRecord = (state: string) => `oauth-flow:${state}`;
const oauthClientRecord = (organizationId: string, userId: string, resourceId: string) =>
  `oauth-client:${organizationId}:${userId}:${resourceId}`;
const ClientJson = Schema.fromJsonString(McpOAuth.Client);
const decodeClientJson = Schema.decodeEffect(ClientJson);
const encodeClientJson = Schema.encodeEffect(ClientJson);

const utc = (millis: number): DateTime.Utc => DateTime.toUtc(DateTime.makeUnsafe(millis));

const fail = (message: string) => Effect.fail(new Credential.OAuthFailed({ message }));

const unauthorized = (
  credentialId: string,
  description: string,
  cause?: McpOAuth.McpOAuthError | CredentialStore.CredentialLockTimeout,
) => new UpstreamUnauthorized({ credentialId, description, cause });

const oauthFailed = (error: McpOAuth.McpOAuthError) => new Credential.OAuthFailed({ message: error.summary });

export const makeUpstreamSignIn = Effect.fn("makeUpstreamSignIn")(function* () {
  const store = yield* CredentialStore.CredentialStore;
  const oauthStore = yield* UpstreamOAuthStore.UpstreamOAuthStore;
  const transactions = yield* Transactions.Transactions;
  const encryption = yield* Encryption.Encryption;
  const config = yield* AuthConfig.AuthConfig;
  // Sign-in reaches URLs a member named: discovery, registration and tokens go through the guard.
  const http = (yield* NetworkGuard.NetworkGuard).guard(yield* McpHttp);
  const random = yield* SecureRandom.SecureRandom;
  const hubRedirectUri = `${config.publicUrl.origin}${callbackPath}`;

  const guarded = <A, E>(effect: Effect.Effect<A, E, McpHttp>) => Effect.provideService(effect, McpHttp, http);

  const now = Effect.map(Clock.currentTimeMillis, utc);

  const unsealClient = (sealed: Uint8Array, record: string) =>
    encryption.decryptString(sealed, record).pipe(Effect.flatMap(decodeClientJson));

  /**
   * Records that a personal connection's kept registration got tokens, so later sign-ins reuse it
   * (`registeredClient`). Only when the kept one is the client that signed in: a sign-in started before another one
   * replaced it says nothing about the replacement.
   */
  const markGranted = Effect.fn("UpstreamSignIn.markGranted")(function* (
    row: CredentialStore.Row,
    client: McpOAuth.Client,
  ) {
    if (row.owner !== "user" || row.user_id === null || row.resource_id === null) {
      return;
    }
    const key = { organizationId: row.organization_id, userId: row.user_id, resourceId: row.resource_id };
    const stored = yield* oauthStore.findClient(key);
    if (Option.isNone(stored)) {
      return;
    }
    const kept = yield* unsealClient(
      stored.value.sealed,
      oauthClientRecord(key.organizationId, key.userId, key.resourceId),
    );
    if (kept.clientId !== client.clientId) {
      return;
    }
    yield* oauthStore.markGranted(key);
  });

  /** Drops a personal connection's kept registration (see `registeredClient`), so its next sign-in registers again. */
  const forgetClient = (row: CredentialStore.Row) =>
    row.owner === "user" && row.user_id !== null && row.resource_id !== null
      ? oauthStore.removeClient({
          organizationId: row.organization_id,
          userId: row.user_id,
          resourceId: row.resource_id,
        })
      : Effect.void;

  /**
   * The dynamically registered client to sign in with. A personal connection keeps one registration per user and
   * server (`upstream_oauth_clients`), across sign-ins and disconnects, while the issuer and redirect URI stay and a
   * sign-in with it has got tokens; else agx hub registers again and replaces it. An authorization server may delete a
   * registration nobody signed in with, and then answers the browser with an error page instead of redirecting back,
   * so agx hub would never learn the kept one is gone. Neither does it when the provider forgets one that got tokens; the user
   * then asks for `registerAgain`. A shared credential registers on each sign-in.
   */
  const registeredClient = Effect.fn("UpstreamSignIn.registeredClient")(function* (
    row: CredentialStore.Row,
    discovery: McpOAuth.Discovery,
    redirectUri: string,
    scope: string,
    registerAgain: boolean,
  ) {
    const register = guarded(McpOAuth.register(discovery, { redirectUri, clientName: "agx hub", scope }));
    if (row.owner !== "user" || row.user_id === null || row.resource_id === null) {
      return yield* register;
    }
    const key = { organizationId: row.organization_id, userId: row.user_id, resourceId: row.resource_id };
    const record = oauthClientRecord(key.organizationId, key.userId, key.resourceId);
    const issuer = discovery.authorizationServer.issuer;
    const stored = yield* oauthStore.findClient(key);
    if (
      !registerAgain &&
      Option.isSome(stored) &&
      stored.value.granted &&
      stored.value.issuer === issuer &&
      stored.value.redirectUri === redirectUri
    ) {
      return yield* unsealClient(stored.value.sealed, record);
    }
    const client = yield* register;
    const json = yield* encodeClientJson(client);
    const sealed = yield* encryption.encryptString(json, record);
    yield* oauthStore.putClient(key, { issuer, redirectUri, sealed });
    return client;
  });

  /** Starts signing `row` in for `userId`: the URL to send the browser to, and where the provider sends it back. */
  const start = Effect.fn("UpstreamSignIn.startFlow")(
    function* (
      row: CredentialStore.Row,
      userId: Session.UserId,
      settings: Resource.OAuthSettings,
      serverUrl: string,
      clientSecret: string | null,
      options: Credential.StartAuthorization,
    ) {
      const { discovery } = yield* guarded(McpOAuth.discover(serverUrl));
      const redirectUri =
        settings.redirect === "hub" ? hubRedirectUri : `http://localhost:${settings.loopbackPort}/callback`;
      const scope = McpOAuth.scopeFor(settings.scopes, discovery);
      const client =
        settings.clientId === null
          ? yield* registeredClient(row, discovery, redirectUri, scope, options.registerAgain === true)
          : McpOAuth.staticClient(discovery, settings.clientId, clientSecret);
      const state = yield* RandomId.make("ofl_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      const signIn = yield* McpOAuth.startSignIn({ discovery, client, redirectUri, scope, state });
      const flow = yield* encodeFlowJson({
        verifier: signIn.verifier,
        redirectUri,
        client,
        discovery,
        returnTo: options.returnTo ?? null,
      });
      const sealed = yield* encryption.encryptString(flow, flowRecord(state));
      const expiresAt = DateTime.add(yield* now, { milliseconds: flowLifetimeMillis });
      yield* oauthStore.insertFlow({ state, credentialId: row.id, userId, sealed, expiresAt });
      const authorization: Credential.Authorization = {
        authorizationUrl: signIn.authorizationUrl,
        redirect: settings.redirect,
        redirectUri,
      };
      return authorization;
    },
    Effect.catchTag("McpOAuthError", (error) => Effect.fail(oauthFailed(error))),
  );

  /** Finishes a sign-in from the URL the provider redirected to (`UpstreamCredentials.complete`). */
  const complete = Effect.fn("UpstreamSignIn.complete")(function* (userId: Session.UserId, redirectedTo: string) {
    const url = yield* Effect.try({
      try: () => new URL(redirectedTo),
      catch: () => new Credential.OAuthFailed({ message: "Paste the whole URL from the browser's address bar" }),
    });
    const params = url.searchParams;
    const state = params.get("state");
    if (state === null) {
      return yield* fail("The URL has no state parameter; paste the whole URL the provider redirected to");
    }
    const found = yield* oauthStore.takeFlow({ state, userId });
    if (Option.isNone(found)) {
      return yield* fail("This sign-in is unknown, finished already, or was started by someone else; start again");
    }
    const flowRow = found.value;
    if (DateTime.isLessThanOrEqualTo(flowRow.expiresAt, yield* now)) {
      return yield* fail("This sign-in expired; start again");
    }
    const flow = yield* encryption
      .decryptString(flowRow.sealed, flowRecord(state))
      .pipe(Effect.flatMap(decodeFlowJson));
    const row = yield* store.getRow(flowRow.credentialId);
    const current = row.oauth_state;
    const secret = yield* store.unseal(row);
    if (current === null || !CredentialStore.Secret.guards.OAuth(secret)) {
      return yield* fail("The credential is no longer an OAuth credential");
    }
    const error = params.get("error");
    const code = params.get("code");
    if (error !== null || code === null) {
      const reason = params.get("error_description") ?? error ?? "The provider sent no authorization code";
      if (clientIsGone(error)) {
        yield* forgetClient(row);
        const message = `${staleClientMessage} (${reason})`;
        yield* store.updateOAuth(row.id, (fresh) => fresh, { lastError: message });
        return yield* fail(message);
      }
      yield* store.updateOAuth(row.id, (fresh) => fresh, { lastError: reason });
      return yield* fail(`The provider refused the sign-in: ${reason}`);
    }
    const tokens = yield* guarded(
      McpOAuth.exchangeCode({
        discovery: flow.discovery,
        client: flow.client,
        code,
        iss: params.get("iss") ?? undefined,
        verifier: flow.verifier,
        redirectUri: flow.redirectUri,
      }),
    ).pipe(
      Effect.catchTag("McpOAuthError", (cause) =>
        Effect.gen(function* () {
          if (!clientIsGone(cause.code)) {
            yield* store.updateOAuth(row.id, (fresh) => fresh, { lastError: cause.summary });
            return yield* oauthFailed(cause);
          }
          yield* forgetClient(row);
          const message = `${staleClientMessage} (${cause.summary})`;
          yield* store.updateOAuth(row.id, (fresh) => fresh, { lastError: message });
          return yield* new Credential.OAuthFailed({ message });
        }),
      ),
    );
    const stored = yield* store.updateOAuth(
      row.id,
      (fresh) =>
        CredentialStore.Secret.cases.OAuth.make({ ...fresh, client: flow.client, discovery: flow.discovery, tokens }),
      {
        connected: true,
        expiresAt: tokens.expiresAt === null ? null : utc(tokens.expiresAt),
        scope: tokens.scope,
        lastError: null,
      },
    );
    if (!stored) {
      return yield* fail("The credential is no longer an OAuth credential");
    }
    yield* markGranted(row, flow.client);
    return {
      credential: CredentialStore.toCredential(yield* store.getRow(row.id)),
      organizationId: row.organization_id,
      returnTo: flow.returnTo,
    };
  });

  /**
   * Revokes a removed OAuth credential's tokens upstream (RFC 7009), when its authorization server has a revocation
   * endpoint: the refresh token first, since revoking it ends the grant (section 2.1), then the access token. Best
   * effort: the credential is gone already, so a failure is logged and nothing else.
   */
  const revoke = Effect.fn("UpstreamSignIn.revoke")(
    function* (row: CredentialStore.Row) {
      if (row.kind !== "oauth") {
        return;
      }
      const secret = yield* store.unseal(row);
      if (
        !CredentialStore.Secret.guards.OAuth(secret) ||
        secret.tokens === null ||
        secret.client === null ||
        secret.discovery === null
      ) {
        return;
      }
      const { tokens, client, discovery } = secret;
      const revokeOne = (token: string, hint: McpOAuth.TokenTypeHint) =>
        guarded(McpOAuth.revoke(discovery, client, token, hint)).pipe(
          Effect.timeoutOrElse({
            duration: revocationTimeoutMillis,
            orElse: () => Effect.fail(new McpOAuth.McpOAuthError({ step: "revocation", description: "timed out" })),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning(`Could not revoke the ${hint} of credential ${row.id} upstream`, cause),
          ),
        );
      if (tokens.refreshToken !== null) {
        yield* revokeOne(tokens.refreshToken, "refresh_token");
      }
      yield* revokeOne(tokens.accessToken, "access_token");
    },
    (effect, row) =>
      Effect.catchCause(effect, (cause) => Effect.logWarning(`Could not revoke credential ${row.id} upstream`, cause)),
  );

  // One lock per credential in this replica, so its concurrent requests that find the token expired queue here for the
  // refresh instead of each holding a connection while waiting on the row lock (`refreshGrant`).
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (id: string) =>
    Effect.sync(() => {
      const found = locks.get(id);
      if (found !== undefined) {
        return found;
      }
      const created = Semaphore.makeUnsafe(1);
      locks.set(id, created);
      return created;
    });

  /** Loads an OAuth credential's grant; fails when it has none. */
  const grantOf = Effect.fn("UpstreamSignIn.grantOf")(function* (credentialId: string) {
    const found = yield* store.findById(credentialId);
    if (Option.isNone(found)) {
      return yield* unauthorized(credentialId, "The credential was deleted");
    }
    const row = found.value;
    const secret = yield* store.unseal(row);
    if (!CredentialStore.Secret.guards.OAuth(secret) || row.oauth_state === null) {
      return yield* unauthorized(credentialId, "The credential is not an OAuth credential");
    }
    const { tokens, client, discovery } = secret;
    if (tokens === null || client === null || discovery === null) {
      return yield* unauthorized(credentialId, "Sign in first");
    }
    return { row, state: row.oauth_state, secret, tokens, client, discovery };
  });

  /**
   * Refreshes the grant unless another request already did since `stale` was read. A refused refresh (the grant was
   * revoked or expired) disconnects the credential, so the user is asked to sign in again.
   *
   * Single flight across replicas: a refresh token may rotate, so a second refresh with the token the first one used
   * up is refused and would disconnect the credential. The refresh runs in a transaction holding the credential row
   * `FOR UPDATE`; whoever waited on that lock re-reads the grant after it and takes the token the holder stored. The
   * holder keeps its connection across one token request, bounded by `refreshTimeoutMillis`, and a waiter waits at
   * most `refreshLockTimeoutMillis` (`lock_timeout`). Holding one pooled connection that long per refreshing
   * credential is cheaper and simpler than a lease column with polling, and the in-process semaphore lets only one
   * fiber per replica wait on the row lock.
   */
  const refresh = Effect.fn("UpstreamSignIn.refreshGrant")(function* (credentialId: string, stale: string) {
    const lock = yield* lockOf(credentialId);
    const outcome = yield* lock.withPermits(1)(
      transactions
        .run(
          Effect.gen(function* () {
            yield* store.lock(credentialId, refreshLockTimeoutMillis);
            const grant = yield* grantOf(credentialId);
            const nowMillis = yield* Clock.currentTimeMillis;
            if (grant.tokens.accessToken !== stale && !McpOAuth.isExpired(grant.tokens, nowMillis)) {
              return RefreshOutcome.cases.Token.make({ accessToken: grant.tokens.accessToken });
            }
            const refreshToken = grant.tokens.refreshToken;
            // Stored in the transaction, which commits: the failure is reported after it (see below).
            const disconnect = (message: string) =>
              store
                .storeOAuth(
                  credentialId,
                  { ...grant.secret, tokens: null },
                  { ...grant.state, connected: false, expiresAt: null, lastError: message },
                )
                .pipe(Effect.as(RefreshOutcome.cases.Refused.make({ message })));
            if (refreshToken === null) {
              return yield* disconnect("the access token expired and there is no refresh token");
            }
            const refreshed = yield* guarded(McpOAuth.refresh(grant.discovery, grant.client, refreshToken)).pipe(
              Effect.timeoutOrElse({
                duration: refreshTimeoutMillis,
                orElse: () => Effect.fail(unauthorized(credentialId, "The token endpoint did not answer in time")),
              }),
              Effect.map((tokens): Refreshed => ({ refused: null, tokens })),
              Effect.catchTag("McpOAuthError", (error) =>
                Effect.gen(function* () {
                  if (clientIsGone(error.code)) {
                    yield* forgetClient(grant.row);
                    const gone: Refreshed = { refused: `${staleClientMessage} (${error.summary})`, tokens: null };
                    return gone;
                  }
                  if (error.code === "invalid_grant" || error.status === 400 || error.status === 401) {
                    const refused: Refreshed = { refused: error.summary, tokens: null };
                    return refused;
                  }
                  return yield* unauthorized(credentialId, error.summary, error);
                }),
              ),
            );
            if (refreshed.tokens === null) {
              return yield* disconnect(refreshed.refused);
            }
            const tokens = refreshed.tokens;
            yield* store.storeOAuth(
              credentialId,
              { ...grant.secret, tokens },
              {
                ...grant.state,
                connected: true,
                expiresAt: tokens.expiresAt === null ? null : utc(tokens.expiresAt),
                scope: tokens.scope ?? grant.state.scope,
                lastError: null,
              },
            );
            return RefreshOutcome.cases.Token.make({ accessToken: tokens.accessToken });
          }),
        )
        .pipe(
          // Another replica's refresh outlasted the lock wait: this request fails, the credential stays as it is.
          Effect.catchTag("CredentialLockTimeout", (cause) =>
            Effect.fail(unauthorized(credentialId, "Another refresh of this credential is taking too long", cause)),
          ),
        ),
    );
    return yield* RefreshOutcome.match(outcome, {
      Token: ({ accessToken }) => Effect.succeed(accessToken),
      Refused: ({ message }) => Effect.fail(unauthorized(credentialId, `Sign in again: ${message}`)),
    });
  });

  /** The grant's access token, refreshed first when it expired. */
  const token = Effect.fn("UpstreamSignIn.currentToken")(function* (credentialId: string) {
    const grant = yield* grantOf(credentialId);
    const nowMillis = yield* Clock.currentTimeMillis;
    return McpOAuth.isExpired(grant.tokens, nowMillis)
      ? yield* refresh(credentialId, grant.tokens.accessToken)
      : grant.tokens.accessToken;
  });

  return UpstreamSignIn.of({ start, complete, revoke, token, refresh });
});

export const UpstreamSignInLive = Layer.effect(UpstreamSignIn, makeUpstreamSignIn()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
