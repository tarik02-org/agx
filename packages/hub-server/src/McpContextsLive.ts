import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Harness from "@agx-hub/domain/Harness";
import * as Selection from "@agx-hub/domain/Selection";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as EventBus from "./EventBus.ts";
import * as RandomId from "./RandomId.ts";
import { ContextId, Grants, McpContexts } from "./McpContexts.ts";
import type { AgentInfo, Change, Kept, Key } from "./McpContexts.ts";

const ContextJson = Schema.fromJsonString(Selection.Context);
const TagsJson = Schema.fromJsonString(ContextTag.ContextTags);

export const noGrants: Grants = { resources: [], tools: [] };
const GrantsJson = Schema.fromJsonString(Grants);

/** The columns a write sets besides the key: JSON as text. */
interface Columns {
  readonly context?: string;
  readonly tags?: string;
  readonly harness?: string | null;
  readonly agent_name?: string | null;
  readonly agent_version?: string | null;
}

/** The columns a key is kept under. */
const KeyRow = Schema.Struct({
  user_id: Schema.String,
  client_id: Schema.String,
  api_token_id: Schema.NullOr(Schema.String),
  oauth_client_id: Schema.NullOr(Schema.String),
  launch: Schema.NullOr(Schema.String),
});

export const makeMcpContexts = Effect.fn("makeMcpContexts")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const matches = (key: Key) => sql`
    user_id = ${key.userId} AND client_id = ${key.clientId} AND api_token_id IS NOT DISTINCT FROM ${key.apiTokenId}
    AND oauth_client_id IS NOT DISTINCT FROM ${key.oauthClientId} AND launch IS NOT DISTINCT FROM ${key.launch}
  `;

  const none = Schema.encodeEffect(ContextJson)(Selection.Context.cases.None.make({}));

  /** Inserts the row of `key` with `columns` set, or updates them on the row there is. */
  const upsert = Effect.fn("McpContexts.upsert")(function* (key: Key, columns: Columns) {
    const id = yield* RandomId.make("ctx_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const row = {
      id,
      user_id: key.userId,
      client_id: key.clientId,
      credential: key.apiTokenId === null ? "oauth" : "api_token",
      api_token_id: key.apiTokenId,
      oauth_client_id: key.oauthClientId,
      launch: key.launch,
      context: yield* none,
      ...columns,
    };
    const names = Object.keys(columns);
    const rows = yield* sql<{ id: string }>`
      INSERT INTO mcp_contexts ${sql.insert(row)}
      ON CONFLICT (client_id, api_token_id, oauth_client_id, launch) DO UPDATE
      SET ${names.length === 0 ? sql`id = mcp_contexts.id` : sql.csv(names.map((name) => sql`${sql(name)} = excluded.${sql(name)}`))}
      RETURNING id
    `;
    const found = rows[0];
    if (found === undefined) {
      return yield* Effect.die("A context upsert answered no row");
    }
    return yield* Schema.decodeEffect(ContextId)(found.id);
  });

  const find = SqlSchema.findOneOption({
    Request: EventBus.ContextKey,
    Result: Schema.Struct({
      context: Selection.Context,
      tags: Schema.Array(ContextTag.ContextTag),
      harness: Schema.NullOr(Harness.HarnessName),
      agent_name: Schema.NullOr(Schema.String),
      agent_version: Schema.NullOr(Schema.String),
      grants: Grants,
    }),
    execute: (key) => sql`
      SELECT context, tags, harness, agent_name, agent_version, grants FROM mcp_contexts WHERE ${matches(key)}
    `,
  });

  const get = Effect.fn("McpContexts.get")(function* (key: Key) {
    const found = yield* find(key);
    return Option.match(found, {
      onNone: (): Kept => ({
        context: Selection.Context.cases.None.make({}),
        tags: [],
        harness: null,
        agent: null,
        grants: noGrants,
      }),
      onSome: ({ agent_name: name, agent_version: version, ...row }): Kept => ({
        ...row,
        agent: name === null ? null : { name, version },
      }),
    });
  });

  const setAgent = Effect.fn("McpContexts.setAgent")(function* (
    key: Key,
    harness: Harness.HarnessName | null,
    agent: AgentInfo | null,
  ) {
    yield* upsert(key, { harness, agent_name: agent?.name ?? null, agent_version: agent?.version ?? null });
  });

  const set = Effect.fn("McpContexts.set")(function* (key: Key, change: Change) {
    const current = yield* get(key);
    const context = change.context ?? current.context;
    const tags = change.tags === undefined ? current.tags : ContextTag.union(change.tags);
    yield* upsert(key, {
      context: yield* Schema.encodeEffect(ContextJson)(context),
      tags: yield* Schema.encodeEffect(TagsJson)(tags),
    });
    return { ...current, context, tags };
  });

  const ensure = (key: Key) => upsert(key, {});

  const findKey = SqlSchema.findOneOption({
    Request: ContextId,
    Result: KeyRow,
    execute: (id) =>
      sql`SELECT user_id, client_id, api_token_id, oauth_client_id, launch FROM mcp_contexts WHERE id = ${id}`,
  });

  const keyOfId = Effect.fn("McpContexts.keyOfId")(function* (id: ContextId) {
    return Option.map(yield* findKey(id), (row): Key => ({
      userId: row.user_id,
      clientId: row.client_id,
      apiTokenId: row.api_token_id,
      oauthClientId: row.oauth_client_id,
      launch: row.launch,
    }));
  });

  const grant = Effect.fn("McpContexts.grant")(function* (key: Key, grants: Grants) {
    const id = yield* ensure(key);
    const added = yield* Schema.encodeEffect(GrantsJson)(grants);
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
  });

  return McpContexts.of({ get, set, setAgent, ensure, keyOfId, grant });
});

export const McpContextsLive: Layer.Layer<McpContexts, never, SqlClient.SqlClient> = Layer.effect(
  McpContexts,
  makeMcpContexts(),
).pipe(Layer.provide(SecureRandom.layerWebCrypto));
