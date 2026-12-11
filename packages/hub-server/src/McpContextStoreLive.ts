import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Harness from "@agx-hub/domain/Harness";
import * as Selection from "@agx-hub/domain/Selection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import * as EventBus from "./EventBus.ts";
import { ContextId, Grants } from "./McpContexts.ts";
import type { Key, Kept } from "./McpContexts.ts";
import { McpContextStore } from "./McpContextStore.ts";
import type { OAuthContexts, Upsert } from "./McpContextStore.ts";

const encodeContextJson = Schema.encodeEffect(Schema.fromJsonString(Selection.Context));
const encodeSignalsJson = Schema.encodeEffect(Schema.fromJsonString(ContextSignal.ContextSignals));
const encodeGrantsJson = Schema.encodeEffect(Schema.fromJsonString(Grants));

const KeptRow = Schema.Struct({
  context: Selection.Context,
  signals: Schema.Array(ContextSignal.ContextSignal),
  harness: Schema.NullOr(Harness.HarnessName),
  agent_name: Schema.NullOr(Schema.String),
  agent_version: Schema.NullOr(Schema.String),
  grants: Grants,
});

/** The columns a key is kept under. */
const KeyRow = Schema.Struct({
  user_id: Schema.String,
  client_id: Schema.String,
  api_token_id: Schema.NullOr(Schema.String),
  oauth_client_id: Schema.NullOr(Schema.String),
  launch: Schema.NullOr(Schema.String),
});

export const makeMcpContextStore = Effect.fn("makeMcpContextStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const matches = (key: Key) => sql`
    user_id = ${key.userId} AND client_id = ${key.clientId} AND api_token_id IS NOT DISTINCT FROM ${key.apiTokenId}
    AND oauth_client_id IS NOT DISTINCT FROM ${key.oauthClientId} AND launch IS NOT DISTINCT FROM ${key.launch}
  `;

  const findKept = SqlSchema.findOneOption({
    Request: EventBus.ContextKey,
    Result: KeptRow,
    execute: (key) => sql`
      SELECT context, signals, harness, agent_name, agent_version, grants FROM mcp_contexts WHERE ${matches(key)}
    `,
  });

  const find = Effect.fn("McpContextStore.find")(function* (key: Key) {
    return Option.map(yield* findKept(key), ({ agent_name: name, agent_version: version, ...row }): Kept => ({
      ...row,
      agent: name === null ? null : { name, version },
    }));
  }, Database.failsAs("McpContextStore.find"));

  const findIdRow = SqlSchema.findOneOption({
    Request: EventBus.ContextKey,
    Result: Schema.Struct({ id: ContextId }),
    execute: (key) => sql`SELECT id FROM mcp_contexts WHERE ${matches(key)}`,
  });
  const findId = Effect.fn("McpContextStore.findId")(function* (key: Key) {
    return Option.map(yield* findIdRow(key), (row) => row.id);
  }, Database.failsAs("McpContextStore.findId"));

  const decodeUpserted = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: ContextId })));

  const upsert = Effect.fn("McpContextStore.upsert")(function* ({ id, key, columns }: Upsert) {
    const set: Record<string, string | null> = {};
    if (columns.context !== undefined) {
      set["context"] = yield* encodeContextJson(columns.context);
    }
    if (columns.signals !== undefined) {
      set["signals"] = yield* encodeSignalsJson(columns.signals);
    }
    if (columns.harness !== undefined) {
      set["harness"] = columns.harness;
    }
    if (columns.agent !== undefined) {
      set["agent_name"] = columns.agent?.name ?? null;
      set["agent_version"] = columns.agent?.version ?? null;
    }
    const row = {
      id,
      user_id: key.userId,
      client_id: key.clientId,
      credential: key.apiTokenId === null ? "oauth" : "api_token",
      api_token_id: key.apiTokenId,
      oauth_client_id: key.oauthClientId,
      launch: key.launch,
      context: yield* encodeContextJson(Selection.Context.cases.None.make({})),
      ...set,
    };
    const names = Object.keys(set);
    const [found] = yield* decodeUpserted(
      yield* sql`
        INSERT INTO mcp_contexts ${sql.insert(row)}
        ON CONFLICT (client_id, api_token_id, oauth_client_id, launch) DO UPDATE
        SET ${names.length === 0 ? sql`id = mcp_contexts.id` : sql.csv(names.map((name) => sql`${sql(name)} = excluded.${sql(name)}`))}
        RETURNING id
      `,
    );
    if (found === undefined) {
      return yield* Effect.die("A context upsert answered no row");
    }
    return found.id;
  }, Database.failsAs("McpContextStore.upsert"));

  const findKeyRow = SqlSchema.findOneOption({
    Request: ContextId,
    Result: KeyRow,
    execute: (id) =>
      sql`SELECT user_id, client_id, api_token_id, oauth_client_id, launch FROM mcp_contexts WHERE id = ${id}`,
  });

  const findKey = Effect.fn("McpContextStore.findKey")(function* (id: ContextId) {
    return Option.map(yield* findKeyRow(id), (row): Key => ({
      userId: row.user_id,
      clientId: row.client_id,
      apiTokenId: row.api_token_id,
      oauthClientId: row.oauth_client_id,
      launch: row.launch,
    }));
  }, Database.failsAs("McpContextStore.findKey"));

  const addGrants = Effect.fn("McpContextStore.addGrants")(function* (id: ContextId, grants: Grants) {
    const added = yield* encodeGrantsJson(grants);
    yield* sql`
      UPDATE mcp_contexts SET grants = jsonb_build_object(
        'resources', (
          SELECT coalesce(jsonb_agg(DISTINCT entry), '[]'::jsonb)
          FROM jsonb_array_elements((grants -> 'resources') || (${added}::jsonb -> 'resources')) entry
        ),
        'tools', (
          SELECT coalesce(jsonb_agg(DISTINCT entry), '[]'::jsonb)
          FROM jsonb_array_elements((grants -> 'tools') || (${added}::jsonb -> 'tools')) entry
        )
      )
      WHERE id = ${id}
    `;
  }, Database.failsAs("McpContextStore.addGrants"));

  const deleteOAuth = Effect.fn("McpContextStore.deleteOAuth")(function* ({
    userId,
    clientId,
    oauthClientId,
  }: OAuthContexts) {
    yield* sql`
      DELETE FROM mcp_contexts
      WHERE credential = 'oauth' AND user_id = ${userId} AND client_id = ${clientId}
        ${oauthClientId === undefined ? sql`` : sql`AND oauth_client_id = ${oauthClientId}`}
    `;
  }, Database.failsAs("McpContextStore.deleteOAuth"));

  // An OAuth grant's contexts go once nothing of it authenticates any more; an API token's go with it.
  const deleteUnauthenticated = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.String }),
    execute: () => sql`
      DELETE FROM mcp_contexts c
      WHERE c.credential = 'oauth' AND NOT EXISTS (
        SELECT 1 FROM oauth_access_tokens t
        WHERE t.user_id = c.user_id AND t.client_id = c.oauth_client_id AND t.reference_id = c.client_id
          AND t.revoked IS NULL AND t.expires_at > now()
      ) AND NOT EXISTS (
        SELECT 1 FROM oauth_refresh_tokens r
        WHERE r.user_id = c.user_id AND r.client_id = c.oauth_client_id AND r.reference_id = c.client_id
          AND r.revoked IS NULL AND (r.expires_at IS NULL OR r.expires_at > now())
      )
      RETURNING c.id
    `,
  })(undefined).pipe(
    Effect.map((rows) => rows.length),
    Database.failsAs("McpContextStore.deleteUnauthenticated"),
    Effect.withSpan("McpContextStore.deleteUnauthenticated"),
  );

  const findSignals = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ signals: Schema.Array(Schema.String), harness: Schema.NullOr(Schema.String) }),
    execute: (userIds) => sql`SELECT signals, harness FROM mcp_contexts WHERE user_id IN ${sql.in(userIds)}`,
  });
  const signalsOf = Effect.fn("McpContextStore.signalsOf")(function* (userIds: ReadonlyArray<string>) {
    return userIds.length === 0 ? [] : yield* findSignals(userIds);
  }, Database.failsAs("McpContextStore.signalsOf"));

  return McpContextStore.of({
    find,
    findId,
    upsert,
    findKey,
    addGrants,
    deleteOAuth,
    deleteUnauthenticated,
    signalsOf,
  });
});

export const McpContextStoreLive = Layer.effect(McpContextStore, makeMcpContextStore());
