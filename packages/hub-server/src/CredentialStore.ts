/**
 * Where upstream credentials are kept: the `upstream_credentials` rows, each secret sealed with `Encryption` under the
 * credential's record, and the row lock that serializes changes to an OAuth credential's grant.
 */
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Team from "@agx-hub/domain/Team";
import * as McpOAuth from "@agx-hub/mcp/McpOAuth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";

/** What a credential holds, sealed: a token, headers, or an OAuth client registration and its tokens. */
export const Secret = Schema.TaggedUnion({
  None: {},
  Bearer: { token: Schema.String },
  Headers: { headers: Schema.Record(Schema.String, Schema.String) },
  OAuth: {
    /** A static client's secret, entered with the credential; personal ones take the server's instead. */
    clientSecret: Schema.NullOr(Schema.String),
    /** The client the current tokens were issued to, and where it signed in; set by a completed sign-in. */
    client: Schema.NullOr(McpOAuth.Client),
    discovery: Schema.NullOr(McpOAuth.Discovery),
    tokens: Schema.NullOr(McpOAuth.Tokens),
  },
});
export type Secret = typeof Secret.Type;
const SecretJson = Schema.fromJsonString(Secret);
export const encodeSecretJson = Schema.encodeEffect(SecretJson);
const decodeSecretJson = Schema.decodeEffect(SecretJson);

/**
 * The middleware that authenticates agx hub's requests to an upstream server with `secret`. An OAuth grant's token is
 * read, and refreshed, per request: that middleware is `oauth`, which needs the sign-in service.
 */
export const authorize = (
  secret: Secret,
  oauth: (client: HttpClient.HttpClient) => HttpClient.HttpClient,
): ((client: HttpClient.HttpClient) => HttpClient.HttpClient) =>
  Secret.match(secret, {
    None: () => (client: HttpClient.HttpClient) => client,
    Bearer: ({ token }) => HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    Headers: ({ headers }) => HttpClient.mapRequest(HttpClientRequest.setHeaders(headers)),
    OAuth: () => oauth,
  });

export const credentialRecord = (id: string) => `credential:${id}`;

/**
 * A credential's secret, opened with the master key under its record. One that does not decrypt is a broken deployment,
 * not a request error: the edges treat its failure as unexpected.
 */
export const openSecret = (encryption: Encryption.Encryption["Service"], id: string, sealed: Uint8Array) =>
  encryption.decryptString(sealed, credentialRecord(id)).pipe(Effect.flatMap(decodeSecretJson));

export const Row = Schema.Struct({
  id: Credential.CredentialId,
  organization_id: Session.OrganizationId,
  owner: Schema.Literals(["user", "org", "team"]),
  user_id: Schema.NullOr(Session.UserId),
  team_id: Schema.NullOr(Team.TeamId),
  resource_id: Schema.NullOr(Resource.ResourceId),
  connection_name: Schema.NullOr(Resource.ConnectionName),
  auth_method: Schema.NullOr(Schema.String),
  name: Schema.String,
  kind: Credential.CredentialKind,
  sealed: Schema.Uint8Array,
  header_names: Schema.Array(Schema.String),
  oauth_state: Schema.NullOr(Credential.OAuthState),
  position: Schema.NullOr(Schema.Int),
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});
export type Row = typeof Row.Type;

const ownerOf = (row: Row): Credential.Owner => {
  if (row.owner === "user" && row.user_id !== null) {
    return Credential.Owner.cases.User.make({ userId: row.user_id });
  }
  if (row.owner === "team" && row.team_id !== null) {
    return Credential.Owner.cases.Team.make({ teamId: row.team_id });
  }
  return Credential.Owner.cases.Org.make({});
};

export const toCredential = (row: Row): Credential.Credential => ({
  id: row.id,
  name: row.name,
  owner: ownerOf(row),
  kind: row.kind,
  resourceId: row.resource_id,
  connection: row.connection_name,
  method: row.auth_method,
  headerNames: row.header_names,
  oauth: row.oauth_state,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** What a credential is written with: its secret and what the API shows of it. */
export interface Write {
  readonly kind: Credential.CredentialKind;
  readonly headerNames: ReadonlyArray<string>;
  readonly oauth: Credential.OAuthState | null;
  readonly secret: Secret;
}

/** What the API shows of a secret: header names, and the OAuth configuration with no tokens yet. */
export const describe = Effect.fn("CredentialStore.describe")(function* (input: Credential.SecretInput) {
  return yield* Credential.SecretInput.match(input, {
    None: () =>
      Effect.succeed({ kind: "none" as const, headerNames: [], oauth: null, secret: Secret.cases.None.make({}) }),
    Bearer: ({ token }) =>
      Effect.succeed({
        kind: "bearer" as const,
        headerNames: [],
        oauth: null,
        secret: Secret.cases.Bearer.make({ token }),
      }),
    Headers: ({ headers }) =>
      Effect.succeed({
        kind: "headers" as const,
        headerNames: Object.keys(headers),
        oauth: null,
        secret: Secret.cases.Headers.make({ headers }),
      }),
    OAuth: ({ serverUrl, settings, clientSecret }) =>
      Effect.succeed({
        kind: "oauth" as const,
        headerNames: [],
        oauth: {
          serverUrl,
          settings,
          connected: false,
          expiresAt: null,
          scope: null,
          lastError: null,
        } satisfies Credential.OAuthState,
        secret: Secret.cases.OAuth.make({ clientSecret, client: null, discovery: null, tokens: null }),
      }),
  });
});

/** Another transaction held the credential's row lock longer than the wait allowed (`CredentialStore.lock`). */
export class CredentialLockTimeout extends Schema.TaggedError<CredentialLockTimeout>()("CredentialLockTimeout", {
  credentialId: Schema.String,
}) {}

/** What finds one of a user's connections. */
export const PersonalKey = Schema.Struct({
  organizationId: Session.OrganizationId,
  userId: Session.UserId,
  resourceId: Resource.ResourceId,
  connection: Resource.ConnectionName,
});
export type PersonalKey = typeof PersonalKey.Type;

/** The credential rows, read and written with their secrets sealed. */
export class CredentialStore extends Context.Service<
  CredentialStore,
  {
    readonly findById: (id: string) => Effect.Effect<Option.Option<Row>, Database.DatabaseError>;
    /** The organization's shared credentials and the user's own personal ones. */
    readonly findVisible: (request: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<ReadonlyArray<Row>, Database.DatabaseError>;
    readonly findPersonal: (key: PersonalKey) => Effect.Effect<Option.Option<Row>, Database.DatabaseError>;
    readonly findShared: (request: {
      readonly organizationId: Session.OrganizationId;
      readonly ids: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<Row>, Database.DatabaseError>;
    readonly deleteById: (id: string) => Effect.Effect<ReadonlyArray<Row>, Database.DatabaseError>;
    readonly deletePersonal: (key: PersonalKey) => Effect.Effect<ReadonlyArray<Row>, Database.DatabaseError>;
    /** The row's secret, opened (`openSecret`); one that does not decode is a broken row. */
    readonly unseal: (row: Row) => Effect.Effect<Secret, Database.DatabaseError | Encryption.OpenFailure>;
    /**
     * Locks a credential's row until the surrounding transaction ends, waiting at most `timeoutMillis` for another
     * transaction holding it; past that, `CredentialLockTimeout`, and the transaction can only roll back.
     */
    readonly lock: (
      id: string,
      timeoutMillis: number,
    ) => Effect.Effect<void, CredentialLockTimeout | Database.DatabaseError>;
    readonly getRow: (id: string) => Effect.Effect<Row, Database.DatabaseError>;
    readonly insert: (
      organizationId: Session.OrganizationId,
      owner: Credential.Owner,
      resourceId: Resource.ResourceId | null,
      name: string,
      write: Write,
      method?: string | null,
      connection?: Resource.ConnectionName | null,
    ) => Effect.Effect<Row, Database.DatabaseError | Encryption.EncryptionFailed>;
    readonly rewrite: (
      row: Row,
      name: string,
      write: Write,
      method?: string | null,
    ) => Effect.Effect<Row, Database.DatabaseError | Encryption.EncryptionFailed>;
    readonly rename: (id: string, name: string) => Effect.Effect<Row, Database.DatabaseError>;
    /** Moves a connection to another name, renaming its credential to match. */
    readonly renameConnection: (
      id: string,
      connection: Resource.ConnectionName,
      name: string,
    ) => Effect.Effect<void, Database.DatabaseError>;
    /**
     * Places a user's connections to a server in the order of `names`: each at its index, and any not named after them
     * (no position). Names of no connection are ignored.
     */
    readonly reorderConnections: (
      request: Omit<PersonalKey, "connection"> & { readonly names: ReadonlyArray<Resource.ConnectionName> },
    ) => Effect.Effect<void, Database.DatabaseError>;
    /** Stores an OAuth credential's new secret and state, leaving its name and kind. */
    readonly storeOAuth: (
      id: string,
      secret: Secret,
      state: Credential.OAuthState,
    ) => Effect.Effect<void, Database.DatabaseError | Encryption.EncryptionFailed>;
    /**
     * Changes an OAuth credential's secret and state from what is stored now, holding the row `FOR UPDATE` as
     * `refreshGrant` does: written from an earlier read, a refresh in between would be undone, its rotated refresh token
     * replaced by the one it used up. `false` when the credential is no OAuth credential any more.
     */
    readonly updateOAuth: (
      id: string,
      change: (secret: typeof Secret.cases.OAuth.Type) => Secret,
      patch: Partial<Credential.OAuthState>,
    ) => Effect.Effect<boolean, Database.DatabaseError | Encryption.EncryptionFailed | Encryption.OpenFailure>;
    /** Changes an OAuth credential's state from what is stored now, under the row lock (`updateOAuth`). */
    readonly changeOAuthState: (
      row: Row,
      patch: Partial<Credential.OAuthState>,
    ) => Effect.Effect<Row, Database.DatabaseError>;
  }
>()("@agx-hub/server/CredentialStore") {}
