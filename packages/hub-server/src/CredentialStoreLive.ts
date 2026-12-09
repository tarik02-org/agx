import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import * as Database from "./Database.ts";
import * as Encryption from "./Encryption.ts";
import * as RandomId from "./RandomId.ts";
import {
  CredentialLockTimeout,
  CredentialStore,
  PersonalKey,
  Row,
  Secret,
  SecretJson,
  credentialRecord,
  openSecret,
} from "./CredentialStore.ts";
import type { Write } from "./CredentialStore.ts";

const columns = `id, organization_id, owner, user_id, team_id, resource_id, connection_name, auth_method, name, kind, sealed,
  header_names, oauth_state, position, created_at, updated_at`;

/**
 * Deletes the credentials `which` picks, answering their rows as they were: after any refresh holding one `FOR UPDATE`
 * committed, so with its last tokens. Their unfinished OAuth sign-ins go with them (by cascade).
 */
const deleteWhere = Effect.fn("CredentialStore.deleteWhere")(function* (
  sql: SqlClient.SqlClient,
  which: Statement.Fragment,
) {
  return yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Row,
    execute: () => sql`DELETE FROM upstream_credentials WHERE ${which} RETURNING ${sql.literal(columns)}`,
  })(undefined);
}, Database.failsAs("CredentialStore.delete"));

const OAuthStateJson = Schema.fromJsonString(Credential.OAuthState);
const HeaderNamesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const ConnectionNamesJson = Schema.fromJsonString(Schema.Array(Resource.ConnectionName));

const encodeState = (state: Credential.OAuthState) => Schema.encodeEffect(OAuthStateJson)(state);

export const makeCredentialStore = Effect.fn("makeCredentialStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encryption = yield* Encryption.Encryption;
  const random = yield* SecureRandom.SecureRandom;

  const findById = Effect.fn("CredentialStore.findById")(
    SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Row,
      execute: (id) => sql`SELECT ${sql.literal(columns)} FROM upstream_credentials c WHERE id = ${id}`,
    }),
    Database.failsAs("CredentialStore.findById"),
  );

  /** The organization's shared credentials and the user's own personal ones. */
  const findVisible = Effect.fn("CredentialStore.findVisible")(
    SqlSchema.findAll({
      Request: Schema.Struct({ organizationId: Session.OrganizationId, userId: Session.UserId }),
      Result: Row,
      execute: ({ organizationId, userId }) => sql`
        SELECT ${sql.literal(columns)} FROM upstream_credentials c
        WHERE organization_id = ${organizationId} AND (owner <> 'user' OR user_id = ${userId})
        ORDER BY owner = 'user', lower(name), created_at
      `,
    }),
    Database.failsAs("CredentialStore.findVisible"),
  );

  const findPersonal = Effect.fn("CredentialStore.findPersonal")(
    SqlSchema.findOneOption({
      Request: PersonalKey,
      Result: Row,
      execute: ({ organizationId, userId, resourceId, connection }) => sql`
        SELECT ${sql.literal(columns)} FROM upstream_credentials c
        WHERE owner = 'user' AND organization_id = ${organizationId} AND user_id = ${userId}
          AND resource_id = ${resourceId} AND connection_name = ${connection}
      `,
    }),
    Database.failsAs("CredentialStore.findPersonal"),
  );

  const findShared = Effect.fn("CredentialStore.findShared")(
    SqlSchema.findAll({
      Request: Schema.Struct({ organizationId: Session.OrganizationId, ids: Schema.Array(Schema.String) }),
      Result: Row,
      execute: ({ organizationId, ids }) => sql`
        SELECT ${sql.literal(columns)} FROM upstream_credentials c
        WHERE organization_id = ${organizationId} AND owner <> 'user' AND id IN ${sql.in(ids)}
      `,
    }),
    Database.failsAs("CredentialStore.findShared"),
  );

  const deleteById = (id: string) => deleteWhere(sql, sql`id = ${id}`);

  const deletePersonal = ({ organizationId, userId, resourceId, connection }: PersonalKey) =>
    deleteWhere(
      sql,
      sql`owner = 'user' AND organization_id = ${organizationId} AND user_id = ${userId}
        AND resource_id = ${resourceId} AND connection_name = ${connection}`,
    );

  // A value that does not decrypt under the master key is a broken deployment, not a request error.
  const seal = Effect.fn("CredentialStore.seal")(function* (id: string, secret: Secret) {
    const json = yield* Schema.encodeEffect(SecretJson)(secret);
    return yield* encryption.encryptString(json, credentialRecord(id)).pipe(Effect.orDie);
  });

  const unseal = Effect.fn("CredentialStore.unseal")(
    (row: Row) => openSecret(encryption, row.id, row.sealed),
    Database.failsAs("CredentialStore.unseal"),
  );

  /** Locks a credential's row until the surrounding transaction ends. */
  const lockRow = (id: string) =>
    sql`SELECT id FROM upstream_credentials c WHERE id = ${id} FOR UPDATE`.pipe(Effect.asVoid);

  const lock = Effect.fn("CredentialStore.lock")(function* (id: string, timeoutMillis: number) {
    yield* sql`SELECT set_config('lock_timeout', ${`${timeoutMillis}ms`}, true)`;
    yield* lockRow(id).pipe(
      Effect.catchReason("SqlError", "LockTimeoutError", () =>
        Effect.fail(new CredentialLockTimeout({ credentialId: id })),
      ),
    );
  }, Database.failsAs("CredentialStore.lock"));

  const getRow = Effect.fn("CredentialStore.getRow")(function* (id: string) {
    const found = yield* findById(id);
    if (Option.isNone(found)) {
      return yield* Effect.die(`Credential ${id} vanished`);
    }
    return found.value;
  });

  const insert = Effect.fn("CredentialStore.insert")(function* (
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
      User: ({ userId }) => ({ owner: "user", userId, teamId: null }),
      Org: () => ({ owner: "org", userId: null, teamId: null }),
      Team: ({ teamId }) => ({ owner: "team", userId: null, teamId }),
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
  }, Database.failsAs("CredentialStore.insert"));

  const rewrite = Effect.fn("CredentialStore.rewrite")(function* (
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
      WHERE id = ${row.id}
    `;
    return yield* getRow(row.id);
  }, Database.failsAs("CredentialStore.rewrite"));

  const rename = Effect.fn("CredentialStore.rename")(
    (id: string, name: string) =>
      sql`UPDATE upstream_credentials SET name = ${name} WHERE id = ${id}`.pipe(Effect.andThen(getRow(id))),
    Database.failsAs("CredentialStore.rename"),
  );

  /** Moves a connection to another name, renaming its credential to match. */
  const renameConnection = Effect.fn("CredentialStore.renameConnection")(
    (id: string, connection: Resource.ConnectionName, name: string) =>
      sql`
        UPDATE upstream_credentials
        SET connection_name = ${connection}, name = ${name}
        WHERE id = ${id}
      `.pipe(Effect.asVoid),
    Database.failsAs("CredentialStore.renameConnection"),
  );

  /**
   * Places a user's connections to a server in the order of `names`: each at its index, and any not named after them
   * (no position). Names of no connection are ignored.
   */
  const reorderConnections = Effect.fn("CredentialStore.reorderConnections")(function* ({
    organizationId,
    userId,
    resourceId,
    names,
  }: Omit<PersonalKey, "connection"> & { readonly names: ReadonlyArray<Resource.ConnectionName> }) {
    const order = yield* Schema.encodeEffect(ConnectionNamesJson)(names);
    yield* sql`
      UPDATE upstream_credentials
      SET position = (
        SELECT min(t.ordinality) - 1
        FROM jsonb_array_elements_text(${order}::jsonb) WITH ORDINALITY AS t(name, ordinality)
        WHERE t.name = connection_name
      )
      WHERE owner = 'user' AND organization_id = ${organizationId} AND user_id = ${userId}
        AND resource_id = ${resourceId}
    `;
  }, Database.failsAs("CredentialStore.reorderConnections"));

  /** Stores an OAuth credential's new secret and state, leaving its name and kind. */
  const storeOAuth = Effect.fn("CredentialStore.storeOAuth")(function* (
    id: string,
    secret: Secret,
    state: Credential.OAuthState,
  ) {
    const sealed = yield* seal(id, secret);
    const encoded = yield* encodeState(state);
    yield* sql`
      UPDATE upstream_credentials SET sealed = ${sealed}, oauth_state = ${encoded}::jsonb
      WHERE id = ${id}
    `;
  }, Database.failsAs("CredentialStore.storeOAuth"));

  /**
   * Changes an OAuth credential's secret and state from what is stored now, holding the row `FOR UPDATE` as
   * `refreshGrant` does: written from an earlier read, a refresh in between would be undone, its rotated refresh token
   * replaced by the one it used up. `false` when the credential is no OAuth credential any more.
   */
  const updateOAuth = Effect.fn("CredentialStore.updateOAuth")(function* (
    id: string,
    change: (secret: typeof Secret.cases.OAuth.Type) => Secret,
    patch: Partial<Credential.OAuthState>,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lockRow(id);
        const row = yield* getRow(id);
        const secret = yield* unseal(row);
        if (row.oauth_state === null || !Secret.guards.OAuth(secret)) {
          return false;
        }
        yield* storeOAuth(id, change(secret), { ...row.oauth_state, ...patch });
        return true;
      }),
    );
  }, Database.failsAs("CredentialStore.updateOAuth"));

  /** Changes an OAuth credential's state from what is stored now, under the row lock (`updateOAuth`). */
  const changeOAuthState = Effect.fn("CredentialStore.changeOAuthState")(function* (
    row: Row,
    patch: Partial<Credential.OAuthState>,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lockRow(row.id);
        const current = (yield* getRow(row.id)).oauth_state;
        if (current !== null) {
          const encoded = yield* encodeState({ ...current, ...patch });
          yield* sql`
            UPDATE upstream_credentials SET oauth_state = ${encoded}::jsonb WHERE id = ${row.id}
          `;
        }
      }),
    );
    return yield* getRow(row.id);
  }, Database.failsAs("CredentialStore.changeOAuthState"));

  return CredentialStore.of({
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
  });
});

export const CredentialStoreLive = Layer.effect(CredentialStore, makeCredentialStore()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
