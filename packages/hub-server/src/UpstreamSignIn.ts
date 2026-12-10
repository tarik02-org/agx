/**
 * The OAuth side of upstream credentials, everything that talks to an authorization server (through `NetworkGuard`):
 * starting a sign-in, finishing it from the provider's redirect, keeping the grant's access token fresh, and revoking a
 * removed credential's tokens.
 */
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Session from "@agx-hub/domain/Session";
import type * as Resource from "@agx-hub/domain/Resource";
import * as McpOAuth from "@agx-hub/mcp/McpOAuth";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as CredentialStore from "./CredentialStore.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";

/** A query failed, or a sealed sign-in, registration or secret does not seal, open or decode. */
type Failure = Database.DatabaseError | Schema.SchemaError | Encryption.EncryptionFailed | Encryption.OpenFailure;

/** Where agx hub's own OAuth redirect lands (`UpstreamHandlers.callback`). */
export const callbackPath = "/oauth/upstream/callback";

/**
 * A request was refused before it was sent: the OAuth credential holds no usable token. `cause` is the token endpoint's
 * refusal or the row lock that was not got, when one of those is why.
 */
export class UpstreamUnauthorized extends Schema.TaggedError<UpstreamUnauthorized>()("UpstreamUnauthorized", {
  credentialId: Schema.String,
  /** Why, for people: what to do about it, or the authorization server's account. */
  description: Schema.String,
  cause: Schema.optional(Schema.Union([McpOAuth.McpOAuthError, CredentialStore.CredentialLockTimeout])),
}) {
  override get message(): string {
    return `Credential ${this.credentialId} holds no usable token`;
  }
}

/** Sign-ins and grants of the credentials in `CredentialStore`. */
export class UpstreamSignIn extends Context.Service<
  UpstreamSignIn,
  {
    /**
     * Starts signing `row` in for `userId`: the URL to send the browser to, and where the provider sends it back.
     * `options.registerAgain` registers a new client in place of the one a personal connection keeps.
     */
    readonly start: (
      row: CredentialStore.Row,
      userId: Session.UserId,
      settings: Resource.OAuthSettings,
      serverUrl: string,
      clientSecret: string | null,
      options: Credential.StartAuthorization,
    ) => Effect.Effect<Credential.Authorization, Credential.OAuthFailed | Failure>;
    /** Finishes a sign-in from the URL the provider redirected to (`UpstreamCredentials.complete`). */
    readonly complete: (
      userId: Session.UserId,
      redirectedTo: string,
    ) => Effect.Effect<Completed, Credential.OAuthFailed | Failure>;
    /**
     * Revokes a removed OAuth credential's tokens upstream (RFC 7009), when its authorization server has a revocation
     * endpoint. Best effort: the credential is gone already, so a failure is logged and nothing else.
     */
    readonly revoke: (row: CredentialStore.Row) => Effect.Effect<void>;
    /** The grant's access token, refreshed first when it expired. */
    readonly token: (credentialId: string) => Effect.Effect<string, UpstreamUnauthorized | Failure>;
    /** Refreshes the grant unless another request already did since `stale` was read. */
    readonly refresh: (credentialId: string, stale: string) => Effect.Effect<string, UpstreamUnauthorized | Failure>;
  }
>()("@agx-hub/server/UpstreamSignIn") {}

/** A finished sign-in: the credential it filled, its organization, and the page it started from, if it said. */
export interface Completed {
  readonly credential: Credential.Credential;
  readonly organizationId: Session.OrganizationId;
  readonly returnTo: string | null;
}
