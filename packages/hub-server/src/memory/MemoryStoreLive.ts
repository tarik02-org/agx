import type * as Client from "@agx-hub/domain/Client";
import * as Memory from "@agx-hub/domain/Memory";
import type * as Session from "@agx-hub/domain/Session";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import type * as Statement from "effect/sql/Statement";
import * as Database from "../Database.ts";
import { MemoryStore, State } from "./MemoryStore.ts";
import type { Changed, NewBatch, Owner, Search, Write } from "./MemoryStore.ts";

const sourceFields = {
  client_name: Schema.NullOr(Schema.String),
  harness: Schema.NullOr(Schema.String),
  batch_remote: Schema.NullOr(Schema.String),
};
type SourceRow = Schema.Struct<typeof sourceFields>["Type"];

const sourceOf = (row: SourceRow): Memory.Source => ({
  clientName: row.client_name,
  harness: row.harness,
  gitRemote: row.batch_remote,
});

const MemoryRow = Schema.Struct({
  id: Memory.MemoryId,
  version: Memory.Version,
  /** The current version's state: the row's own columns are for finding it. */
  state: State,
  last_read_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  read_count: Schema.Int,
  created_at: Schema.DateTimeUtcFromDate,
  changed_at: Schema.DateTimeUtcFromDate,
  ...sourceFields,
});
const decodeMemories = Schema.decodeUnknownEffect(Schema.Array(MemoryRow));

const toMemory = (row: typeof MemoryRow.Type): Memory.Memory => {
  const { deleted: _deleted, ...state } = row.state;
  return {
    id: row.id,
    ...state,
    version: row.version,
    createdAt: row.created_at,
    changedAt: row.changed_at,
    source: sourceOf(row),
    lastReadAt: row.last_read_at,
    readCount: row.read_count,
  };
};

const VersionRow = Schema.Struct({
  version: Memory.Version,
  state: State,
  created_at: Schema.DateTimeUtcFromDate,
  ...sourceFields,
});
const decodeVersions = Schema.decodeUnknownEffect(Schema.Array(VersionRow));

const ChangeRow = Schema.Struct({
  memory_id: Memory.MemoryId,
  batch_id: Memory.BatchId,
  version: Memory.Version,
  current: Memory.Version,
  before: Schema.NullOr(State),
  state: State,
  action: Memory.Action,
  message: Schema.String,
});
const decodeChanges = Schema.decodeUnknownEffect(Schema.Array(ChangeRow));

const BatchRow = Schema.Struct({
  id: Memory.BatchId,
  message: Schema.String,
  created_at: Schema.DateTimeUtcFromDate,
  ...sourceFields,
});
const decodeBatches = Schema.decodeUnknownEffect(Schema.Array(BatchRow));

const encodeState = Schema.encodeEffect(Schema.fromJsonString(State));
const decodeCount = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ count: Schema.Int })]));
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })));

interface PlaceColumns {
  readonly scope: Memory.Scope;
  readonly clientId: Client.ClientId | null;
  readonly contextId: NamedContext.ContextId | null;
  readonly gitRemote: string | null;
  readonly path: string | null;
}

const columnsOf = (place: Memory.Place): PlaceColumns => {
  const none = { scope: Memory.scopeOf(place), clientId: null, contextId: null, gitRemote: null, path: null };
  return Memory.Place.match(place, {
    Global: (): PlaceColumns => none,
    Machine: ({ clientId }): PlaceColumns => ({ ...none, clientId }),
    Context: ({ contextId }): PlaceColumns => ({ ...none, contextId }),
    Repo: ({ gitRemote }): PlaceColumns => ({ ...none, gitRemote }),
    Project: ({ clientId, path }): PlaceColumns => ({ ...none, clientId, path }),
  });
};

/** ASCII punctuation, which the text search parser would otherwise keep inside words such as `pnpm-lock.yaml`. */
const punctuation = "-_./:@#`'\"()[]{}<>,;!?=+*&|~^%$\\";

/** The shortest word a search forgives typos in, and how similar (`pg_trgm`, 0 to 1) a word must be to match. */
const fuzzyLength = 4;
const fuzzySimilarity = 0.5;

export const makeMemoryStore = Effect.fn("makeMemoryStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const owned = (owner: Owner) => sql`m.organization_id = ${owner.organizationId} AND m.user_id = ${owner.userId}`;

  const inPlaces = (places: ReadonlyArray<Memory.Place> | null): Statement.Fragment =>
    places === null
      ? sql`true`
      : places.length === 0
        ? sql`false`
        : sql.or(
            places.map((place) => {
              const { scope, clientId, contextId, gitRemote, path } = columnsOf(place);
              return sql.and([
                sql`m.scope = ${scope}`,
                ...(clientId === null ? [] : [sql`m.client_id = ${clientId}`]),
                ...(contextId === null ? [] : [sql`m.context_id = ${contextId}`]),
                ...(gitRemote === null ? [] : [sql`m.git_remote = ${gitRemote}`]),
                ...(path === null ? [] : [sql`m.path = ${path}`]),
              ]);
            }),
          );

  const select = sql`
    SELECT m.id, m.version, v.state, m.last_read_at, m.read_count, m.created_at, m.changed_at,
           b.client_name, b.harness, b.git_remote AS batch_remote
    FROM memories m
    JOIN memory_versions v ON v.memory_id = m.id AND v.version = m.version
    JOIN memory_batches b ON b.id = v.batch_id
  `;

  const lock = Effect.fn("MemoryStore.lock")(function* (owner: Owner) {
    const key = `agx-hub:memories:${owner.organizationId}:${owner.userId}`;
    yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }, Database.failsAs("MemoryStore.lock"));

  const list = Effect.fn("MemoryStore.list")(function* (owner: Owner, places: ReadonlyArray<Memory.Place> | null) {
    const rows = yield* sql`
      ${select} WHERE ${owned(owner)} AND m.deleted_at IS NULL AND ${inPlaces(places)} ORDER BY m.name, m.id
    `;
    return (yield* decodeMemories(rows)).map(toMemory);
  }, Database.failsAs("MemoryStore.list"));

  const search = Effect.fn("MemoryStore.search")(function* ({ owner, places, words }: Search) {
    if (words.length === 0) {
      return [];
    }
    const query = words.map((word) => `${word}:*`).join(" | ");
    const vector = (column: "name" | "description" | "body", weight: "A" | "B" | "D") =>
      sql`setweight(to_tsvector('english', translate(m.${sql.literal(column)}, ${punctuation}, ${" ".repeat(punctuation.length)})), ${sql.literal(`'${weight}'`)})`;
    const document = sql`(${vector("name", "A")} || ${vector("description", "B")} || ${vector("body", "D")})`;
    const matches = sql`${document} @@ to_tsquery('english', ${query})`;
    // How close the closest word of the name or description is to a searched one; short words are close to too many.
    const similarities = words
      .filter((word) => word.length >= fuzzyLength)
      .map((word) => sql`word_similarity(${word}, m.name || ' ' || m.description)`);
    const similarity = similarities.length === 0 ? sql`0` : sql`greatest(${sql.csv(similarities)})`;
    const rows = yield* sql`
      ${select}
      WHERE ${owned(owner)} AND m.deleted_at IS NULL AND ${inPlaces(places)}
        AND (${matches} OR ${similarity} >= ${fuzzySimilarity})
      ORDER BY ${matches} DESC, ts_rank(${document}, to_tsquery('english', ${query})) DESC, ${similarity} DESC,
               m.name, m.id
    `;
    return (yield* decodeMemories(rows)).map(toMemory);
  }, Database.failsAs("MemoryStore.search"));

  const find = Effect.fn("MemoryStore.find")(function* (owner: Owner, ids: ReadonlyArray<Memory.MemoryId>) {
    if (ids.length === 0) {
      return [];
    }
    const rows = yield* sql`${select} WHERE ${owned(owner)} AND m.deleted_at IS NULL AND m.id IN ${sql.in(ids)}`;
    return (yield* decodeMemories(rows)).map(toMemory);
  }, Database.failsAs("MemoryStore.find"));

  const count = Effect.fn("MemoryStore.count")(function* (owner: Owner) {
    const rows = yield* sql`
      SELECT count(*)::integer AS count FROM memories m WHERE ${owned(owner)} AND m.deleted_at IS NULL
    `;
    const [row] = yield* decodeCount(rows);
    return row.count;
  }, Database.failsAs("MemoryStore.count"));

  const countInContext = Effect.fn("MemoryStore.countInContext")(function* (
    organizationId: Session.OrganizationId,
    contextId: NamedContext.ContextId,
  ) {
    const rows = yield* sql`
      SELECT count(*)::integer AS count FROM memories
      WHERE organization_id = ${organizationId} AND context_id = ${contextId} AND deleted_at IS NULL
    `;
    const [row] = yield* decodeCount(rows);
    return row.count;
  }, Database.failsAs("MemoryStore.countInContext"));

  const touch = Effect.fn("MemoryStore.touch")(function* (
    owner: Owner,
    ids: ReadonlyArray<Memory.MemoryId>,
    at: DateTime.Utc,
  ) {
    if (ids.length === 0) {
      return;
    }
    yield* sql`
      UPDATE memories m SET last_read_at = ${DateTime.toDateUtc(at)}, read_count = m.read_count + 1
      WHERE ${owned(owner)} AND m.id IN ${sql.in(ids)}
    `;
  }, Database.failsAs("MemoryStore.touch"));

  const insertBatch = Effect.fn("MemoryStore.insertBatch")(function* (batch: NewBatch) {
    yield* sql`
      INSERT INTO memory_batches (id, organization_id, user_id, message, client_name, harness, git_remote, created_at)
      VALUES (${batch.id}, ${batch.owner.organizationId}, ${batch.owner.userId}, ${batch.message},
              ${batch.source.clientName}, ${batch.source.harness}, ${batch.source.gitRemote},
              ${DateTime.toDateUtc(batch.at)})
    `;
  }, Database.failsAs("MemoryStore.insertBatch"));

  const write = Effect.fn("MemoryStore.write")(function* (change: Write) {
    const { state, owner } = change;
    const { scope, clientId, contextId, gitRemote, path } = columnsOf(state.place);
    const at = DateTime.toDateUtc(change.at);
    const deletedAt = state.deleted ? at : null;
    yield* sql`
      INSERT INTO memories (id, organization_id, user_id, scope, client_id, context_id, git_remote, path, name, description, type,
                            body, pinned, version, deleted_at, changed_at, created_at)
      VALUES (${change.id}, ${owner.organizationId}, ${owner.userId}, ${scope}, ${clientId}, ${contextId}, ${gitRemote}, ${path},
              ${state.name}, ${state.description}, ${state.type}, ${state.body}, ${state.pinned}, ${change.version},
              ${deletedAt}, ${at}, ${at})
      ON CONFLICT (id) DO UPDATE SET
        scope = EXCLUDED.scope, client_id = EXCLUDED.client_id, context_id = EXCLUDED.context_id, git_remote = EXCLUDED.git_remote,
        path = EXCLUDED.path, name = EXCLUDED.name, description = EXCLUDED.description, type = EXCLUDED.type,
        body = EXCLUDED.body, pinned = EXCLUDED.pinned, version = EXCLUDED.version,
        deleted_at = EXCLUDED.deleted_at, changed_at = EXCLUDED.changed_at
    `;
    const encoded = yield* encodeState(state);
    yield* sql`
      INSERT INTO memory_versions (memory_id, version, batch_id, action, state, created_at)
      VALUES (${change.id}, ${change.version}, ${change.batchId}, ${change.action}, ${encoded}::jsonb, ${at})
    `;
  }, Database.failsAs("MemoryStore.write"));

  const versions = Effect.fn("MemoryStore.versions")(function* (owner: Owner, id: Memory.MemoryId) {
    const rows = yield* sql`
      SELECT v.version, v.state, v.created_at, b.client_name, b.harness, b.git_remote AS batch_remote
      FROM memories m
      JOIN memory_versions v ON v.memory_id = m.id
      JOIN memory_batches b ON b.id = v.batch_id
      WHERE ${owned(owner)} AND m.id = ${id}
      ORDER BY v.version DESC
    `;
    return (yield* decodeVersions(rows)).map((row): Memory.MemoryVersion => ({
      ...row.state,
      version: row.version,
      createdAt: row.created_at,
      source: sourceOf(row),
    }));
  }, Database.failsAs("MemoryStore.versions"));

  /** The changes of batches, with the version each replaced. */
  const changeRows = (owner: Owner, batchIds: ReadonlyArray<string>) =>
    batchIds.length === 0
      ? Effect.succeed([])
      : Effect.flatMap(
          sql`
            SELECT v.memory_id, v.batch_id, v.version, m.version AS current, p.state AS before, v.state, v.action, b.message
            FROM memory_versions v
            JOIN memory_batches b ON b.id = v.batch_id
            JOIN memories m ON m.id = v.memory_id
            LEFT JOIN memory_versions p ON p.memory_id = v.memory_id AND p.version = v.version - 1
            WHERE ${owned(owner)} AND v.batch_id IN ${sql.in(batchIds)}
            ORDER BY m.name, m.id
          `,
          decodeChanges,
        );

  const batches = Effect.fn("MemoryStore.batches")(function* (owner: Owner, limit: number) {
    const rows = yield* decodeBatches(
      yield* sql`
        SELECT id, message, created_at, client_name, harness, git_remote AS batch_remote
        FROM memory_batches
        WHERE organization_id = ${owner.organizationId} AND user_id = ${owner.userId}
          AND EXISTS (SELECT 1 FROM memory_versions v WHERE v.batch_id = memory_batches.id)
        ORDER BY created_at DESC, id
        LIMIT ${limit}
      `,
    );
    const changes = yield* changeRows(
      owner,
      rows.map((row) => row.id),
    );
    return rows.map((row): Memory.Batch => ({
      id: row.id,
      message: row.message,
      source: sourceOf(row),
      createdAt: row.created_at,
      changes: changes
        .filter((change) => change.batch_id === row.id)
        .map((change) => ({
          memoryId: change.memory_id,
          name: change.state.name,
          scope: Memory.scopeOf(change.state.place),
          action: change.action,
          undoable: change.version === change.current && (change.before !== null || change.version === 1),
        })),
    }));
  }, Database.failsAs("MemoryStore.batches"));

  const changesOf = Effect.fn("MemoryStore.changesOf")(function* (owner: Owner, batchId: Memory.BatchId) {
    return (yield* changeRows(owner, [batchId])).map((row): Changed => ({
      memoryId: row.memory_id,
      version: row.version,
      current: row.current,
      before: Option.fromNullOr(row.before),
      after: row.state,
      action: row.action,
      message: row.message,
    }));
  }, Database.failsAs("MemoryStore.changesOf"));

  const deleteOwnedBy = Effect.fn("MemoryStore.deleteOwnedBy")(function* (owner: Owner) {
    yield* sql`DELETE FROM memories m WHERE ${owned(owner)}`;
    yield* sql`
      DELETE FROM memory_batches WHERE organization_id = ${owner.organizationId} AND user_id = ${owner.userId}
    `;
  }, Database.failsAs("MemoryStore.deleteOwnedBy"));

  const deleteDeparted = Effect.gen(function* () {
    const deleted = yield* sql`
      DELETE FROM memories m
      WHERE NOT EXISTS (
        SELECT 1 FROM members WHERE members.organization_id = m.organization_id AND members.user_id = m.user_id
      )
      RETURNING m.id
    `;
    return (yield* decodeIds(deleted)).length;
  }).pipe(Effect.withSpan("MemoryStore.deleteDeparted"), Database.failsAs("MemoryStore.deleteDeparted"));

  const deleteBefore = Effect.fn("MemoryStore.deleteBefore")(function* (before: Date) {
    const memories = yield* decodeIds(yield* sql`DELETE FROM memories WHERE deleted_at < ${before} RETURNING id`);
    // A version is as old as the change that replaced it, which undoing needs it for.
    const replaced = yield* decodeIds(
      yield* sql`
        DELETE FROM memory_versions v
        USING memory_versions next
        WHERE next.memory_id = v.memory_id AND next.version = v.version + 1 AND next.created_at < ${before}
        RETURNING v.memory_id AS id
      `,
    );
    yield* sql`
      DELETE FROM memory_batches b
      WHERE NOT EXISTS (SELECT 1 FROM memory_versions v WHERE v.batch_id = b.id)
    `;
    return memories.length + replaced.length;
  }, Database.failsAs("MemoryStore.deleteBefore"));

  return MemoryStore.of({
    lock,
    list,
    search,
    find,
    count,
    countInContext,
    touch,
    insertBatch,
    write,
    versions,
    batches,
    changesOf,
    deleteOwnedBy,
    deleteDeparted,
    deleteBefore,
  });
});

export const MemoryStoreLive = Layer.effect(MemoryStore, makeMemoryStore());
