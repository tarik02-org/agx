/**
 * Where upstream credentials are kept: the `upstream_credentials` rows, each secret sealed with `Encryption` under the
 * credential's record, and the row lock that serializes changes to an OAuth credential's grant.
 */
import { Credential, Resource, Session, Team } from "@agx-hub/domain";
import { McpOAuth } from "@agx-hub/mcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import * as Encryption from "./Encryption.ts";
import * as Live from "./Live.ts";
import * as RandomId from "./RandomId.ts";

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

const OAuthStateJson = Schema.fromJsonString(Credential.OAuthState);
const HeaderNamesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const ConnectionNamesJson = Schema.fromJsonString(Schema.Array(Resource.ConnectionName));

const credentialRecord = (id: string) => `credential:${id}`;

/**
 * A credential's secret, opened with the master key under its record. One that does not decrypt is a broken deployment,
 * not a request error.
 */
export const openSecret = (encryption: Encryption.Encryption["Service"], id: string, sealed: Uint8Array) =>
  encryption
    .decryptString(sealed, credentialRecord(id))
    .pipe(Effect.orDie, Effect.flatMap(Schema.decodeEffect(SecretJson)));

const Row = Schema.Struct({
  id: Credential.CredentialId,
  organization_id: Session.OrganizationId,
  owner: Schema.Literals(["User", "Org", "Team"]),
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

const columns = `id, organization_id, owner, user_id, team_id, resource_id, connection_name, auth_method, name, kind, sealed,
  header_names, oauth_state, position, created_at, updated_at`;

/**
 * Deletes the credentials `which` picks, answering their rows as they were: after any refresh holding one `FOR UPDATE`
 * committed, so with its last tokens. Their unfinished OAuth sign-ins go with them.
 */
export const softDelete = Effect.fn("CredentialStore.softDelete")(function* (
  sql: SqlClient.SqlClient,
  which: Statement.Fragment,
) {
  const deleted = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Row,
    execute: () => sql`
      UPDATE upstream_credentials SET deleted_at = now() WHERE deleted_at IS NULL AND ${which}
      RETURNING ${sql.literal(columns)}
    `,
  })(undefined);
  const ids = deleted.map((row) => row.id);
  if (ids.length > 0) {
    yield* sql`DELETE FROM upstream_oauth_flows WHERE credential_id IN ${sql.in(ids)}`;
  }
  return deleted;
});

const ownerOf = (row: Row): Credential.Owner => {
  if (row.owner === "User" && row.user_id !== null) {
    return Credential.Owner.cases.User.make({ userId: row.user_id });
  }
  if (row.owner === "Team" && row.team_id !== null) {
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
export const describe = Effect.fn("UpstreamCredentials.describe")(function* (input: Credential.SecretInput) {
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

const encodeState = (state: Credential.OAuthState) => Schema.encodeEffect(OAuthStateJson)(state);

/** What finds one of a user's connections. */
const PersonalKey = Schema.Struct({
  organizationId: Session.OrganizationId,
  userId: Session.UserId,
  resourceId: Resource.ResourceId,
  connection: Resource.ConnectionName,
});

/** The credential rows, read and written with their secrets sealed. */
export type Store = Effect.Success<ReturnType<typeof make>>;

export const make = Effect.fn("CredentialStore.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encryption = yield* Encryption.Encryption;
  const random = yield* SecureRandom.SecureRandom;

  const findById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Row,
    execute: (id) => sql`SELECT ${sql.literal(columns)} FROM ${sql.literal(Live.credentials)} c WHERE id = ${id}`,
  });

  /** The organization's shared credentials and the user's own personal ones. */
  const findVisible = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, userId: Session.UserId }),
    Result: Row,
    execute: ({ organizationId, userId }) => sql`
      SELECT ${sql.literal(columns)} FROM ${sql.literal(Live.credentials)} c
      WHERE organization_id = ${organizationId} AND (owner <> 'User' OR user_id = ${userId})
      ORDER BY owner = 'User', lower(name), created_at
    `,
  });

  const findPersonal = SqlSchema.findOneOption({
    Request: PersonalKey,
    Result: Row,
    execute: ({ organizationId, userId, resourceId, connection }) => sql`
      SELECT ${sql.literal(columns)} FROM ${sql.literal(Live.credentials)} c
      WHERE owner = 'User' AND organization_id = ${organizationId} AND user_id = ${userId}
        AND resource_id = ${resourceId} AND connection_name = ${connection}
    `,
  });

  const findShared = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, ids: Schema.Array(Schema.String) }),
    Result: Row,
    execute: ({ organizationId, ids }) => sql`
      SELECT ${sql.literal(columns)} FROM ${sql.literal(Live.credentials)} c
      WHERE organization_id = ${organizationId} AND owner <> 'User' AND id IN ${sql.in(ids)}
    `,
  });

  const deleteById = (id: string) =>
    softDelete(sql, sql`id IN (SELECT id FROM ${sql.literal(Live.credentials)} c WHERE id = ${id})`);

  const deletePersonal = ({ organizationId, userId, resourceId, connection }: typeof PersonalKey.Type) =>
    softDelete(
      sql,
      sql`id IN (
        SELECT id FROM ${sql.literal(Live.credentials)} c
        WHERE owner = 'User' AND organization_id = ${organizationId} AND user_id = ${userId}
          AND resource_id = ${resourceId} AND connection_name = ${connection}
      )`,
    );

  // A value that does not decrypt under the master key is a broken deployment, not a request error.
  const seal = Effect.fn("UpstreamCredentials.seal")(function* (id: string, secret: Secret) {
    const json = yield* Schema.encodeEffect(SecretJson)(secret);
    return yield* encryption.encryptString(json, credentialRecord(id)).pipe(Effect.orDie);
  });

  const unseal = (row: Row) => openSecret(encryption, row.id, row.sealed);

  /** Locks a credential's row until the surrounding transaction ends. */
  const lock = (id: string) =>
    sql`SELECT id FROM ${sql.literal(Live.credentials)} c WHERE id = ${id} FOR UPDATE`.pipe(Effect.asVoid);

  const getRow = Effect.fn("UpstreamCredentials.getRow")(function* (id: string) {
    const found = yield* findById(id);
    if (Option.isNone(found)) {
      return yield* Effect.die(`Credential ${id} vanished`);
    }
    return found.value;
  });

  const insert = Effect.fn("UpstreamCredentials.insert")(function* (
    organizationId: Session.OrganizationId,
    owner: Credential.Owner,
    resourceId: Resource.ResourceId | null,
    name: string,
    write: Write,
    method: string | null = null,
    connection: Resource.ConnectionName | null = null,
  ) {
    const id = yield* RandomId.make("crd_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const sealed = yield* seal(id, write.secret);
    const ownerColumns = Credential.Owner.match(owner, {
      User: ({ userId }) => ({ owner: "User", userId, teamId: null }),
      Org: () => ({ owner: "Org", userId: null, teamId: null }),
      Team: ({ teamId }) => ({ owner: "Team", userId: null, teamId }),
    });
    const headerNames = yield* Schema.encodeEffect(HeaderNamesJson)(write.headerNames);
    const state = write.oauth === null ? null : yield* encodeState(write.oauth);
    yield* sql`
      INSERT INTO upstream_credentials
        (id, organization_id, owner, user_id, team_id, resource_id, connection_name, auth_method, name, kind, sealed,
         header_names, oauth_state)
      VALUES (${id}, ${organizationId}, ${ownerColumns.owner}, ${ownerColumns.userId}, ${ownerColumns.teamId},
              ${resourceId}, ${connection}, ${method}, ${name}, ${write.kind}, ${sealed}, ${headerNames}::jsonb,
              ${state}::jsonb)
    `;
    return yield* getRow(id);
  });

  const rewrite = Effect.fn("UpstreamCredentials.rewrite")(function* (
    row: Row,
    name: string,
    write: Write,
    method: string | null = row.auth_method,
  ) {
    const sealed = yield* seal(row.id, write.secret);
    const headerNames = yield* Schema.encodeEffect(HeaderNamesJson)(write.headerNames);
    const state = write.oauth === null ? null : yield* encodeState(write.oauth);
    yield* sql`
      UPDATE upstream_credentials
      SET name = ${name}, kind = ${write.kind}, sealed = ${sealed}, header_names = ${headerNames}::jsonb,
          oauth_state = ${state}::jsonb, auth_method = ${method}
      WHERE id = ${row.id} AND deleted_at IS NULL
    `;
    return yield* getRow(row.id);
  });

  const rename = (id: string, name: string) =>
    sql`UPDATE upstream_credentials SET name = ${name} WHERE id = ${id} AND deleted_at IS NULL`.pipe(
      Effect.andThen(getRow(id)),
    );

  /** Moves a connection to another name, renaming its credential to match. */
  const renameConnection = (id: string, connection: Resource.ConnectionName, name: string) =>
    sql`
      UPDATE upstream_credentials
      SET connection_name = ${connection}, name = ${name}
      WHERE id = ${id} AND deleted_at IS NULL
    `.pipe(Effect.asVoid);

  /**
   * Places a user's connections to a server in the order of `names`: each at its index, and any not named after them
   * (no position). Names of no connection are ignored.
   */
  const reorderConnections = Effect.fn("UpstreamCredentials.reorderConnections")(function* ({
    organizationId,
    userId,
    resourceId,
    names,
  }: Omit<typeof PersonalKey.Type, "connection"> & { readonly names: ReadonlyArray<Resource.ConnectionName> }) {
    const order = yield* Schema.encodeEffect(ConnectionNamesJson)(names);
    yield* sql`
      UPDATE upstream_credentials
      SET position = (
        SELECT min(t.ordinality) - 1
        FROM jsonb_array_elements_text(${order}::jsonb) WITH ORDINALITY AS t(name, ordinality)
        WHERE t.name = connection_name
      )
      WHERE owner = 'User' AND organization_id = ${organizationId} AND user_id = ${userId}
        AND resource_id = ${resourceId} AND deleted_at IS NULL
    `;
  });

  /** Stores an OAuth credential's new secret and state, leaving its name and kind. */
  const storeOAuth = Effect.fn("UpstreamCredentials.storeOAuth")(function* (
    id: string,
    secret: Secret,
    state: Credential.OAuthState,
  ) {
    const sealed = yield* seal(id, secret);
    const encoded = yield* encodeState(state);
    yield* sql`
      UPDATE upstream_credentials SET sealed = ${sealed}, oauth_state = ${encoded}::jsonb
      WHERE id = ${id} AND deleted_at IS NULL
    `;
  });

  /**
   * Changes an OAuth credential's secret and state from what is stored now, holding the row `FOR UPDATE` as
   * `refreshGrant` does: written from an earlier read, a refresh in between would be undone, its rotated refresh token
   * replaced by the one it used up. `false` when the credential is no OAuth credential any more.
   */
  const updateOAuth = Effect.fn("UpstreamCredentials.updateOAuth")(function* (
    id: string,
    change: (secret: typeof Secret.cases.OAuth.Type) => Secret,
    patch: Partial<Credential.OAuthState>,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(id);
        const row = yield* getRow(id);
        const secret = yield* unseal(row);
        if (row.oauth_state === null || !Secret.guards.OAuth(secret)) {
          return false;
        }
        yield* storeOAuth(id, change(secret), { ...row.oauth_state, ...patch });
        return true;
      }),
    );
  });

  /** Changes an OAuth credential's state from what is stored now, under the row lock (`updateOAuth`). */
  const changeOAuthState = Effect.fn("UpstreamCredentials.changeOAuthState")(function* (
    row: Row,
    patch: Partial<Credential.OAuthState>,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(row.id);
        const current = (yield* getRow(row.id)).oauth_state;
        if (current !== null) {
          const encoded = yield* encodeState({ ...current, ...patch });
          yield* sql`
            UPDATE upstream_credentials SET oauth_state = ${encoded}::jsonb WHERE id = ${row.id} AND deleted_at IS NULL
          `;
        }
      }),
    );
    return yield* getRow(row.id);
  });

  return {
    findById,
    findVisible,
    findPersonal,
    findShared,
    deleteById,
    deletePersonal,
    unseal,
    lock,
    getRow,
    insert,
    rewrite,
    rename,
    renameConnection,
    reorderConnections,
    storeOAuth,
    updateOAuth,
    changeOAuthState,
  };
});
