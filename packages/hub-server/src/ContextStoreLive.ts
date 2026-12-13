import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { ContextStore } from "./ContextStore.ts";
import type { ContextKey, NamedContextChange, NewNamedContext } from "./ContextStore.ts";

const ContextRow = Schema.Struct({
  id: NamedContext.ContextId,
  name: Schema.String,
  description: Schema.String,
  owner_user_id: Schema.NullOr(Session.UserId),
  clauses: Schema.Array(NamedContext.MatchClause),
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});
type ContextRow = typeof ContextRow.Type;

const toContext = (row: ContextRow): NamedContext.NamedContext => ({
  id: row.id,
  name: row.name,
  description: row.description,
  ownerId: row.owner_user_id,
  clauses: row.clauses,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const encodeClausesJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(NamedContext.MatchClause)));
const Id = Schema.Struct({ id: Schema.String });
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Id));
const Key = Schema.Struct({ organizationId: Session.OrganizationId, contextId: NamedContext.ContextId });

export const makeContextStore = Effect.fn("makeContextStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findAll = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: ContextRow,
    execute: (organizationId) => sql`
      SELECT id, name, description, owner_user_id, clauses, created_at, updated_at
      FROM contexts
      WHERE organization_id = ${organizationId}
      ORDER BY id
    `,
  });
  const list = Effect.fn("ContextStore.list")(function* (organizationId: Session.OrganizationId) {
    return (yield* findAll(organizationId)).map(toContext);
  }, Database.failsAs("ContextStore.list"));

  const findOne = SqlSchema.findOneOption({
    Request: Key,
    Result: ContextRow,
    execute: ({ organizationId, contextId }) => sql`
      SELECT id, name, description, owner_user_id, clauses, created_at, updated_at
      FROM contexts
      WHERE organization_id = ${organizationId} AND id = ${contextId}
    `,
  });
  const find = Effect.fn("ContextStore.find")(function* (key: ContextKey) {
    return Option.map(yield* findOne(key), toContext);
  }, Database.failsAs("ContextStore.find"));

  const insert = Effect.fn("ContextStore.insert")(function* (context: NewNamedContext) {
    const clauses = yield* encodeClausesJson(context.clauses);
    const inserted = yield* decodeIds(
      yield* sql`
        INSERT INTO contexts (organization_id, id, owner_user_id, name, description, clauses)
        VALUES (${context.organizationId}, ${context.contextId}, ${context.ownerId}, ${context.name},
                ${context.description}, ${clauses}::jsonb)
        ON CONFLICT DO NOTHING
        RETURNING id
      `,
    );
    return inserted.length > 0;
  }, Database.failsAs("ContextStore.insert"));

  const update = Effect.fn("ContextStore.update")(function* (change: NamedContextChange) {
    const clauses = yield* encodeClausesJson(change.clauses);
    const updated = yield* decodeIds(
      yield* sql`
        UPDATE contexts
        SET name = ${change.name}, description = ${change.description}, clauses = ${clauses}::jsonb
        WHERE organization_id = ${change.organizationId} AND id = ${change.contextId}
        RETURNING id
      `,
    );
    return updated.length > 0;
  }, Database.failsAs("ContextStore.update"));

  const findReferencingRules = SqlSchema.findAll({
    Request: Key,
    Result: Id,
    execute: ({ organizationId, contextId }) => sql`
      SELECT id FROM rules
      WHERE organization_id = ${organizationId} AND context_id = ${contextId}
      ORDER BY seq
    `,
  });
  const referencingRuleIds = Effect.fn("ContextStore.referencingRuleIds")(function* (key: ContextKey) {
    return (yield* findReferencingRules(key)).map((row) => row.id);
  }, Database.failsAs("ContextStore.referencingRuleIds"));

  const remove = Effect.fn("ContextStore.delete")(function* ({ organizationId, contextId }: ContextKey) {
    const deleted = yield* decodeIds(
      yield* sql`
        DELETE FROM contexts
        WHERE organization_id = ${organizationId} AND id = ${contextId}
        RETURNING id
      `,
    );
    return deleted.length > 0;
  }, Database.failsAs("ContextStore.delete"));

  const deleteOwnedBy = Effect.fn("ContextStore.deleteOwnedBy")(function* (owner: {
    readonly organizationId: Session.OrganizationId;
    readonly userId: Session.UserId;
  }) {
    const deleted = yield* decodeIds(
      yield* sql`
        DELETE FROM contexts
        WHERE organization_id = ${owner.organizationId} AND owner_user_id = ${owner.userId}
        RETURNING id
      `,
    );
    return deleted.length;
  }, Database.failsAs("ContextStore.deleteOwnedBy"));

  return ContextStore.of({ list, find, insert, update, referencingRuleIds, delete: remove, deleteOwnedBy });
});

export const ContextStoreLive = Layer.effect(ContextStore, makeContextStore());
