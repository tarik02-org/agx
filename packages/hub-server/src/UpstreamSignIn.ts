/**
 * The OAuth side of upstream credentials, everything that talks to an authorization server (through `NetworkGuard`):
 * starting a sign-in, finishing it from the provider's redirect, keeping the grant's access token fresh, and revoking a
 * removed credential's tokens.
 */
import { Credential, Session } from "@agx-hub/domain";
import type { Resource } from "@agx-hub/domain";
import { McpOAuth } from "@agx-hub/mcp";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as HttpClient from "effect/http/HttpClient";
import * as AuthConfig from "./AuthConfig.ts";
import * as CredentialStore from "./CredentialStore.ts";
import * as Live from "./Live.ts";
import * as Encryption from "./Encryption.ts";
import * as NetworkGuard from "./NetworkGuard.ts";
import * as RandomId from "./RandomId.ts";

/** Where agx hub's own OAuth redirect lands (`UpstreamHandlers.callback`). */
export const callbackPath = "/oauth/upstream/callback";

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

const flowRecord = (state: string) => `oauth-flow:${state}`;
const oauthClientRecord = (organizationId: string, userId: string, resourceId: string) =>
  `oauth-client:${organizationId}:${userId}:${resourceId}`;
const ClientJson = Schema.fromJsonString(McpOAuth.Client);

const FlowRow = Schema.Struct({
  credential_id: Credential.CredentialId,
  sealed: Schema.Uint8Array,
  expires_at: Schema.DateTimeUtcFromDate,
});

/** A request was refused before it was sent: the OAuth credential holds no usable token. */
export class UpstreamUnauthorized extends Schema.TaggedError<UpstreamUnauthorized>()("UpstreamUnauthorized", {
  credentialId: Schema.String,
  description: Schema.String,
}) {
  override get message(): string {
    return this.description;
  }
}

const utc = (millis: number): DateTime.Utc => DateTime.toUtc(DateTime.makeUnsafe(millis));

const fail = (message: string) => Effect.fail(new Credential.OAuthFailed({ message }));

const unauthorized = (credentialId: string, description: string) =>
  new UpstreamUnauthorized({ credentialId, description });

const oauthFailed = (error: McpOAuth.McpOAuthError) => new Credential.OAuthFailed({ message: error.message });

/** Sign-ins and grants of the credentials in `store`. */
export type SignIn = Effect.Success<ReturnType<typeof make>>;

export const make = Effect.fn("UpstreamSignIn.make")(function* (store: CredentialStore.Store) {
  const sql = yield* SqlClient.SqlClient;
  const encryption = yield* Encryption.Encryption;
  const config = yield* AuthConfig.AuthConfig;
  const httpClient = (yield* NetworkGuard.NetworkGuard).guard(yield* HttpClient.HttpClient);
  const random = yield* SecureRandom.SecureRandom;
  const hubRedirectUri = `${config.publicUrl.origin}${callbackPath}`;

  const withPlatform = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
    Effect.provideService(effect, HttpClient.HttpClient, httpClient);

  const now = Effect.map(Clock.currentTimeMillis, utc);

  const findOAuthClient = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Schema.String, userId: Schema.String, resourceId: Schema.String }),
    Result: Schema.Struct({
      issuer: Schema.String,
      redirect_uri: Schema.String,
      sealed: Schema.Uint8Array,
      granted: Schema.Boolean,
    }),
    execute: ({ organizationId, userId, resourceId }) => sql`
      SELECT issuer, redirect_uri, sealed, granted_at IS NOT NULL AS granted
      FROM ${sql.literal(Live.upstreamOAuthClients)} c
      WHERE organization_id = ${organizationId} AND user_id = ${userId} AND resource_id = ${resourceId}
    `,
  });

  const unsealClient = (sealed: Uint8Array, record: string) =>
    encryption.decryptString(sealed, record).pipe(Effect.orDie, Effect.flatMap(Schema.decodeEffect(ClientJson)));

  /**
   * Records that a personal connection's kept registration got tokens, so later sign-ins reuse it
   * (`registeredClient`). Only when the kept one is the client that signed in: a sign-in started before another one
   * replaced it says nothing about the replacement.
   */
  const markGranted = Effect.fn("UpstreamCredentials.markGranted")(function* (
    row: CredentialStore.Row,
    client: McpOAuth.Client,
  ) {
    if (row.owner !== "User" || row.user_id === null || row.resource_id === null) {
      return;
    }
    const key = { organizationId: row.organization_id, userId: row.user_id, resourceId: row.resource_id };
    const stored = yield* findOAuthClient(key);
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
    yield* sql`
      UPDATE upstream_oauth_clients SET granted_at = now()
      WHERE user_id = ${key.userId} AND resource_key = (SELECT key FROM ${sql.literal(Live.resources)} r WHERE r.organization_id = ${key.organizationId} AND r.id = ${key.resourceId})
    `;
  });

  /** Drops a personal connection's kept registration (see `registeredClient`), so its next sign-in registers again. */
  const forgetClient = (row: CredentialStore.Row) =>
    row.owner === "User" && row.user_id !== null && row.resource_id !== null
      ? sql`
          DELETE FROM upstream_oauth_clients
          WHERE user_id = ${row.user_id} AND resource_key = (SELECT key FROM ${sql.literal(Live.resources)} r WHERE r.organization_id = ${row.organization_id} AND r.id = ${row.resource_id})
        `.pipe(Effect.asVoid)
      : Effect.void;

  const takeFlow = SqlSchema.findOneOption({
    Request: Schema.Struct({ state: Schema.String, userId: Session.UserId }),
    Result: FlowRow,
    execute: ({ state, userId }) => sql`
      DELETE FROM upstream_oauth_flows WHERE state = ${state} AND user_id = ${userId}
      RETURNING credential_id, sealed, expires_at
    `,
  });

  /**
   * The dynamically registered client to sign in with. A personal connection keeps one registration per user and
   * server (`upstream_oauth_clients`), across sign-ins and disconnects, while the issuer and redirect URI stay and a
   * sign-in with it has got tokens; else agx hub registers again and replaces it. An authorization server may delete a
   * registration nobody signed in with, and then answers the browser with an error page instead of redirecting back,
   * so agx hub would never learn the kept one is gone. A shared credential registers on each sign-in.
   */
  const registeredClient = Effect.fn("UpstreamCredentials.registeredClient")(function* (
    row: CredentialStore.Row,
    discovery: McpOAuth.Discovery,
    redirectUri: string,
    scope: string,
  ) {
    const register = withPlatform(McpOAuth.register(discovery, { redirectUri, clientName: "agx hub", scope }));
    if (row.owner !== "User" || row.user_id === null || row.resource_id === null) {
      return yield* register;
    }
    const key = { organizationId: row.organization_id, userId: row.user_id, resourceId: row.resource_id };
    const record = oauthClientRecord(key.organizationId, key.userId, key.resourceId);
    const issuer = discovery.authorizationServer.issuer;
    const stored = yield* findOAuthClient(key);
    if (
      Option.isSome(stored) &&
      stored.value.granted &&
      stored.value.issuer === issuer &&
      stored.value.redirect_uri === redirectUri
    ) {
      return yield* unsealClient(stored.value.sealed, record);
    }
    const client = yield* register;
    const json = yield* Schema.encodeEffect(ClientJson)(client);
    const sealed = yield* encryption.encryptString(json, record).pipe(Effect.orDie);
    yield* sql`
      INSERT INTO upstream_oauth_clients (organization_id, user_id, resource_id, issuer, redirect_uri, sealed)
      VALUES (${key.organizationId}, ${key.userId}, ${key.resourceId}, ${issuer}, ${redirectUri}, ${sealed})
      ON CONFLICT (user_id, resource_key) DO UPDATE
      SET issuer = excluded.issuer, redirect_uri = excluded.redirect_uri, sealed = excluded.sealed, created_at = now(),
        granted_at = NULL
    `;
    return client;
  });

  /** Starts signing `row` in for `userId`: the URL to send the browser to, and where the provider sends it back. */
  const start = Effect.fn("UpstreamCredentials.startFlow")(
    function* (
      row: CredentialStore.Row,
      userId: Session.UserId,
      settings: Resource.OAuthSettings,
      serverUrl: string,
      clientSecret: string | null,
      returnTo: string | undefined,
    ) {
      const { discovery } = yield* withPlatform(McpOAuth.discover(serverUrl));
      const redirectUri =
        settings.redirect === "hub" ? hubRedirectUri : `http://localhost:${settings.loopbackPort}/callback`;
      const scope = McpOAuth.scopeFor(settings.scopes, discovery);
      const client =
        settings.clientId === null
          ? yield* registeredClient(row, discovery, redirectUri, scope)
          : McpOAuth.staticClient(discovery, settings.clientId, clientSecret);
      const state = yield* RandomId.make("", 24).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      const signIn = yield* McpOAuth.startSignIn({ discovery, client, redirectUri, scope, state });
      const flow = yield* Schema.encodeEffect(FlowJson)({
        verifier: signIn.verifier,
        redirectUri,
        client,
        discovery,
        returnTo: returnTo ?? null,
      });
      const sealed = yield* encryption.encryptString(flow, flowRecord(state)).pipe(Effect.orDie);
      const expiresAt = DateTime.toDateUtc(DateTime.add(yield* now, { milliseconds: flowLifetimeMillis }));
      yield* sql`
      INSERT INTO upstream_oauth_flows (state, credential_id, user_id, sealed, expires_at)
      VALUES (${state}, ${row.id}, ${userId}, ${sealed}, ${expiresAt})
    `;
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
  const complete = Effect.fn("UpstreamCredentials.complete")(function* (userId: Session.UserId, redirectedTo: string) {
    const url = yield* Effect.try({
      try: () => new URL(redirectedTo),
      catch: () => new Credential.OAuthFailed({ message: "Paste the whole URL from the browser's address bar" }),
    });
    const params = url.searchParams;
    const state = params.get("state");
    if (state === null) {
      return yield* fail("The URL has no state parameter; paste the whole URL the provider redirected to");
    }
    const found = yield* takeFlow({ state, userId });
    if (Option.isNone(found)) {
      return yield* fail("This sign-in is unknown, finished already, or was started by someone else; start again");
    }
    const flowRow = found.value;
    if (DateTime.isLessThanOrEqualTo(flowRow.expires_at, yield* now)) {
      return yield* fail("This sign-in expired; start again");
    }
    const flow = yield* encryption
      .decryptString(flowRow.sealed, flowRecord(state))
      .pipe(Effect.orDie, Effect.flatMap(Schema.decodeEffect(FlowJson)));
    const row = yield* store.getRow(flowRow.credential_id);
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
    const tokens = yield* withPlatform(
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
            yield* store.updateOAuth(row.id, (fresh) => fresh, { lastError: cause.message });
            return yield* oauthFailed(cause);
          }
          yield* forgetClient(row);
          const message = `${staleClientMessage} (${cause.message})`;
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
  const revoke = (row: CredentialStore.Row) =>
    Effect.gen(function* () {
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
        withPlatform(McpOAuth.revoke(discovery, client, token, hint)).pipe(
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
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning(`Could not revoke credential ${row.id} upstream`, cause)),
      Effect.withSpan("UpstreamCredentials.revokeGrant"),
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
  const grantOf = Effect.fn("UpstreamCredentials.grantOf")(function* (credentialId: string) {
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
  const refresh = Effect.fn("UpstreamCredentials.refreshGrant")(function* (credentialId: string, stale: string) {
    const lock = yield* lockOf(credentialId);
    const outcome = yield* lock.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT set_config('lock_timeout', ${`${refreshLockTimeoutMillis}ms`}, true)`;
            yield* store.lock(credentialId);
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
            const refreshed = yield* withPlatform(McpOAuth.refresh(grant.discovery, grant.client, refreshToken)).pipe(
              Effect.timeoutOrElse({
                duration: refreshTimeoutMillis,
                orElse: () => Effect.fail(unauthorized(credentialId, "The token endpoint did not answer in time")),
              }),
              Effect.map((tokens): Refreshed => ({ refused: null, tokens })),
              Effect.catchTag("McpOAuthError", (error) =>
                Effect.gen(function* () {
                  if (clientIsGone(error.code)) {
                    yield* forgetClient(grant.row);
                    const gone: Refreshed = { refused: `${staleClientMessage} (${error.message})`, tokens: null };
                    return gone;
                  }
                  if (error.code === "invalid_grant" || error.status === 400 || error.status === 401) {
                    const refused: Refreshed = { refused: error.message, tokens: null };
                    return refused;
                  }
                  return yield* unauthorized(credentialId, error.message);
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
          Effect.catchReason("SqlError", "LockTimeoutError", () =>
            Effect.fail(unauthorized(credentialId, "Another refresh of this credential is taking too long")),
          ),
        ),
    );
    return yield* RefreshOutcome.match(outcome, {
      Token: ({ accessToken }) => Effect.succeed(accessToken),
      Refused: ({ message }) => Effect.fail(unauthorized(credentialId, `Sign in again: ${message}`)),
    });
  });

  /** The grant's access token, refreshed first when it expired. */
  const token = Effect.fn("UpstreamCredentials.currentToken")(function* (credentialId: string) {
    const grant = yield* grantOf(credentialId);
    const nowMillis = yield* Clock.currentTimeMillis;
    return McpOAuth.isExpired(grant.tokens, nowMillis)
      ? yield* refresh(credentialId, grant.tokens.accessToken)
      : grant.tokens.accessToken;
  });

  return { start, complete, revoke, token, refresh };
});
