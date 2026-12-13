import * as Client from "@agx-hub/domain/Client";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import type { Holder } from "./Clients.ts";
import { ClientStore } from "./ClientStore.ts";
import type { ClientChange, NewApiToken, NewClient } from "./ClientStore.ts";

const encodeSignalsJson = Schema.encodeEffect(Schema.fromJsonString(ContextSignal.ContextSignals));

/** Signals as stored: each once, sorted, as JSON. */
const encodeSignals = (signals: ReadonlyArray<string>) => encodeSignalsJson([...new Set(signals)].toSorted());

/** A row of `clients`, with its credentials. */
const ClientRow = Schema.Struct({
  id: Client.ClientId,
  organization_id: Session.OrganizationId,
  slug: Client.ClientSlug,
  name: Schema.String,
  signals: Schema.Array(ContextSignal.ContextSignal),
  tool_loading: Client.ToolLoading,
  manage: Schema.Boolean,
  created_at: Schema.DateTimeUtcFromDate,
  api_tokens: Schema.Array(
    Schema.Struct({
      id: Client.ApiTokenId,
      name: Schema.String,
      prefix: Schema.String,
      created_at: Schema.DateTimeUtcFromString,
      last_used_at: Schema.NullOr(Schema.DateTimeUtcFromString),
    }),
  ),
  oauth_grants: Schema.Array(
    Schema.Struct({ oauth_client_id: Schema.String, oauth_client_name: Schema.NullOr(Schema.String) }),
  ),
});
type ClientRow = typeof ClientRow.Type;

const toClient = (row: ClientRow): Client.Client => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  signals: row.signals,
  toolLoading: row.tool_loading,
  manage: row.manage,
  apiTokens: row.api_tokens.map((token) => ({
    id: token.id,
    name: token.name,
    prefix: token.prefix,
    createdAt: token.created_at,
    lastUsedAt: token.last_used_at,
  })),
  oauthGrants: row.oauth_grants.map((grant) => ({
    oauthClientId: grant.oauth_client_id,
    oauthClientName: grant.oauth_client_name ?? grant.oauth_client_id,
  })),
  createdAt: row.created_at,
});

const HolderRow = Schema.Struct({
  token_id: Client.ApiTokenId,
  user_id: Session.UserId,
  organization_id: Session.OrganizationId,
  id: Client.ClientId,
  slug: Client.ClientSlug,
  name: Schema.String,
  signals: Schema.Array(ContextSignal.ContextSignal),
  tool_loading: Client.ToolLoading,
  manage: Schema.Boolean,
});

const Id = Schema.Struct({ id: Schema.String });

export const makeClientStore = Effect.fn("makeClientStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const selectClients = sql`
    SELECT c.id, c.organization_id, c.slug, c.name, c.signals, c.tool_loading, c.manage, c.created_at,
           coalesce((
             SELECT jsonb_agg(jsonb_build_object(
                      'id', t.id, 'name', t.name, 'prefix', t.prefix, 'created_at', t.created_at,
                      'last_used_at', t.last_used_at
                    ) ORDER BY t.created_at DESC)
             FROM api_tokens t WHERE t.client_id = c.id
           ), '[]'::jsonb) AS api_tokens,
           coalesce((
             SELECT jsonb_agg(jsonb_build_object('oauth_client_id', g.client_id, 'oauth_client_name', o.name)
                              ORDER BY lower(coalesce(o.name, g.client_id)))
             FROM oauth_consents g LEFT JOIN oauth_clients o ON o.client_id = g.client_id
             WHERE g.reference_id = c.id AND g.user_id = c.user_id
           ), '[]'::jsonb) AS oauth_grants
    FROM clients c
  `;

  const findAll = SqlSchema.findAll({
    Request: Session.UserId,
    Result: ClientRow,
    execute: (userId) => sql`${selectClients} WHERE c.user_id = ${userId} ORDER BY lower(c.name), c.created_at`,
  });
  const list = Effect.fn("ClientStore.list")(function* (userId: Session.UserId) {
    return (yield* findAll(userId)).map(toClient);
  }, Database.failsAs("ClientStore.list"));

  const findOne = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, clientId: Client.ClientId }),
    Result: ClientRow,
    execute: ({ userId, clientId }) => sql`${selectClients} WHERE c.user_id = ${userId} AND c.id = ${clientId}`,
  });
  const find = Effect.fn("ClientStore.find")(function* (client: {
    readonly userId: Session.UserId;
    readonly clientId: Client.ClientId;
  }) {
    return Option.map(yield* findOne(client), toClient);
  }, Database.failsAs("ClientStore.find"));

  const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Id));

  const insert = Effect.fn("ClientStore.insert")(function* (client: NewClient) {
    // One client per name and per slug: two names that make one slug would share the client's context signal.
    const inserted = yield* decodeIds(
      yield* sql`
        INSERT INTO clients (id, organization_id, user_id, slug, name, signals, tool_loading, manage)
        VALUES (${client.id}, ${client.organizationId}, ${client.userId}, ${client.slug}, ${client.name},
                ${yield* encodeSignals(client.signals)}::jsonb, ${client.toolLoading}, ${client.manage})
        ON CONFLICT DO NOTHING
        RETURNING id
      `,
    );
    return inserted.length > 0;
  }, Database.failsAs("ClientStore.insert"));

  const update = Effect.fn("ClientStore.update")(function* (change: ClientChange) {
    const { userId, clientId, name } = change;
    const updated = yield* decodeIds(
      yield* sql`
        UPDATE clients
        SET name = ${name}, signals = ${yield* encodeSignals(change.signals)}::jsonb,
            tool_loading = ${change.toolLoading}, manage = ${change.manage}
        WHERE user_id = ${userId} AND id = ${clientId}
          AND NOT EXISTS (
            SELECT 1 FROM clients other
            WHERE other.user_id = ${userId} AND lower(other.name) = lower(${name}) AND other.id <> ${clientId}
          )
        RETURNING id
      `,
    );
    return updated.length > 0;
  }, Database.failsAs("ClientStore.update"));

  const remove = Effect.fn("ClientStore.delete")(function* (clientId: string) {
    yield* sql`DELETE FROM clients WHERE id = ${clientId}`;
  }, Database.failsAs("ClientStore.delete"));

  const findIdsIn = SqlSchema.findAll({
    Request: Schema.Struct({ userId: Session.UserId, organizationId: Session.OrganizationId }),
    Result: Id,
    execute: ({ userId, organizationId }) => sql`
      SELECT id FROM clients WHERE user_id = ${userId} AND organization_id = ${organizationId}
    `,
  });
  const idsIn = Effect.fn("ClientStore.idsIn")(function* (clients: {
    readonly userId: Session.UserId;
    readonly organizationId: Session.OrganizationId;
  }) {
    return (yield* findIdsIn(clients)).map((row) => row.id);
  }, Database.failsAs("ClientStore.idsIn"));

  const departed = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.String, user_id: Schema.String }),
    execute: () => sql`
      SELECT id, user_id FROM clients d
      WHERE NOT EXISTS (SELECT 1 FROM members m WHERE m.organization_id = d.organization_id AND m.user_id = d.user_id)
    `,
  })(undefined).pipe(
    Effect.map((rows) => rows.map((row) => ({ id: row.id, userId: row.user_id }))),
    Database.failsAs("ClientStore.departed"),
    Effect.withSpan("ClientStore.departed"),
  );

  const insertApiToken = Effect.fn("ClientStore.insertApiToken")(function* (token: NewApiToken) {
    yield* sql`
      INSERT INTO api_tokens (id, client_id, name, prefix, secret_hash)
      VALUES (${token.id}, ${token.clientId}, ${token.name}, ${token.prefix}, ${token.secretHash})
    `;
  }, Database.failsAs("ClientStore.insertApiToken"));

  const deleteApiToken = Effect.fn("ClientStore.deleteApiToken")(function* (token: {
    readonly tokenId: Client.ApiTokenId;
    readonly clientId: Client.ClientId;
  }) {
    const deleted = yield* decodeIds(
      yield* sql`DELETE FROM api_tokens WHERE id = ${token.tokenId} AND client_id = ${token.clientId} RETURNING id`,
    );
    return deleted.length > 0;
  }, Database.failsAs("ClientStore.deleteApiToken"));

  const findHolder = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: HolderRow,
    execute: (secretHash) => sql`
      SELECT t.id AS token_id, c.user_id, c.organization_id, c.id, c.slug, c.name, c.signals, c.tool_loading, c.manage
      FROM api_tokens t JOIN clients c ON c.id = t.client_id
      WHERE t.secret_hash = ${secretHash}
    `,
  });
  const findBySecretHash = Effect.fn("ClientStore.findBySecretHash")(function* (secretHash: string) {
    return Option.map(yield* findHolder(secretHash), (row): Holder => ({
      tokenId: row.token_id,
      userId: row.user_id,
      organizationId: row.organization_id,
      client: {
        id: row.id,
        slug: row.slug,
        name: row.name,
        signals: row.signals,
        toolLoading: row.tool_loading,
        manage: row.manage,
      },
    }));
  }, Database.failsAs("ClientStore.findBySecretHash"));

  // Written at most once a minute per token, so a busy harness does not write on every request.
  const touchApiToken = Effect.fn("ClientStore.touchApiToken")(function* (tokenId: Client.ApiTokenId) {
    yield* sql`
      UPDATE api_tokens SET last_used_at = now()
      WHERE id = ${tokenId} AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')
    `;
  }, Database.failsAs("ClientStore.touchApiToken"));

  const findSignals = SqlSchema.findAll({
    Request: Schema.Array(Session.UserId),
    Result: Schema.Struct({ slug: Schema.String, signals: Schema.Array(Schema.String) }),
    execute: (userIds) => sql`SELECT slug, signals FROM clients WHERE user_id IN ${sql.in(userIds)}`,
  });
  const signalsOf = Effect.fn("ClientStore.signalsOf")(function* (userIds: ReadonlyArray<Session.UserId>) {
    return userIds.length === 0 ? [] : yield* findSignals(userIds);
  }, Database.failsAs("ClientStore.signalsOf"));

  return ClientStore.of({
    list,
    find,
    insert,
    update,
    delete: remove,
    idsIn,
    departed,
    insertApiToken,
    deleteApiToken,
    findBySecretHash,
    touchApiToken,
    signalsOf,
  });
});

export const ClientStoreLive = Layer.effect(ClientStore, makeClientStore());
