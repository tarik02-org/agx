import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import * as Database from "./Database.ts";
import { ResourceStore } from "./ResourceStore.ts";
import type { NewInstructionVersion, NewResource, ResourceChange, ResourceKey } from "./ResourceStore.ts";

const ResourceRow = Schema.Struct({
  id: Resource.ResourceId,
  name: Schema.String,
  description: Schema.String,
  spec: Resource.ResourceSpec,
  owner_user_id: Schema.NullOr(Session.UserId),
  draft: Schema.Boolean,
  labels: Schema.Array(Resource.Label),
  /** A skill resource's source, for its automatic label: its ID, and its repository unless it is local. */
  source_id: Schema.NullOr(Schema.String),
  source_repository: Schema.NullOr(Schema.String),
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});
type ResourceRow = typeof ResourceRow.Type;

const resourceColumns = `r.id, r.name, r.description, r.spec, r.owner_user_id, r.draft, r.labels,
  s.id AS source_id, s.repository_url AS source_repository, r.created_at, r.updated_at`;

/** Resources with the skill source a skill resource names, if it exists. */
const resourcesJoined = `resources r LEFT JOIN skill_sources s
  ON s.organization_id = r.organization_id AND r.kind = 'skill' AND s.id = r.spec ->> 'sourceId'`;

const toResource = (row: ResourceRow): Resource.Resource => ({
  id: row.id,
  name: row.name,
  description: row.description,
  spec: row.spec,
  ownerId: row.owner_user_id,
  draft: row.draft,
  labels: row.labels,
  autoLabels: Resource.autoLabels(
    row.spec,
    row.source_id === null ? null : { id: row.source_id, repositoryUrl: row.source_repository },
  ),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const encodeLabelsJson = Schema.encodeEffect(Schema.fromJsonString(Resource.Labels));
const encodeSpecJson = Schema.encodeEffect(Schema.fromJsonString(Resource.ResourceSpec));

const InstructionVersionRow = Schema.Struct({
  version: Resource.InstructionVersionNumber,
  name: Schema.String,
  description: Schema.String,
  content: Schema.String,
  sort_order: Resource.InstructionsOrder,
  author_id: Schema.NullOr(Schema.String),
  author_name: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  created_at: Schema.DateTimeUtcFromDate,
});

const toInstructionVersion = (
  row: typeof InstructionVersionRow.Type,
  current: boolean,
): Resource.InstructionVersion => ({
  version: row.version,
  name: row.name,
  description: row.description,
  content: row.content,
  order: row.sort_order,
  author: row.author_id === null ? null : { id: row.author_id, name: row.author_name ?? row.author_id },
  message: row.message,
  createdAt: row.created_at,
  current,
});

const SnapshotRow = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  content: Schema.String,
  sort_order: Resource.InstructionsOrder,
});

const Id = Schema.Struct({ id: Schema.String });
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Id));

const Key = Schema.Struct({ organizationId: Session.OrganizationId, resourceId: Resource.ResourceId });

export const makeResourceStore = Effect.fn("makeResourceStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const matches = ({ organizationId, resourceId }: ResourceKey) =>
    sql`organization_id = ${organizationId} AND id = ${resourceId}`;

  /** Deletes the resources `which` picks, answering how many there were. */
  const deleteWhere = (which: Statement.Fragment) =>
    Effect.map(
      Effect.flatMap(sql`DELETE FROM resources WHERE ${which} RETURNING id`, decodeIds),
      (rows) => rows.length,
    );

  const findAll = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: ResourceRow,
    execute: (organizationId) => sql`
      SELECT ${sql.literal(resourceColumns)} FROM ${sql.literal(resourcesJoined)}
      WHERE r.organization_id = ${organizationId} ORDER BY r.id
    `,
  });
  const list = Effect.fn("ResourceStore.list")(function* (organizationId: Session.OrganizationId) {
    return (yield* findAll(organizationId)).map(toResource);
  }, Database.failsAs("ResourceStore.list"));

  const findOne = SqlSchema.findOneOption({
    Request: Key,
    Result: ResourceRow,
    execute: ({ organizationId, resourceId }) => sql`
      SELECT ${sql.literal(resourceColumns)} FROM ${sql.literal(resourcesJoined)}
      WHERE r.organization_id = ${organizationId} AND r.id = ${resourceId}
    `,
  });
  const find = Effect.fn("ResourceStore.find")(function* (key: ResourceKey) {
    return Option.map(yield* findOne(key), toResource);
  }, Database.failsAs("ResourceStore.find"));

  const findIds = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: Id,
    execute: (organizationId) => sql`SELECT id FROM resources r WHERE organization_id = ${organizationId}`,
  });
  const ids = Effect.fn("ResourceStore.ids")(function* (organizationId: Session.OrganizationId) {
    return (yield* findIds(organizationId)).map((row) => row.id);
  }, Database.failsAs("ResourceStore.ids"));

  const findSharedIds = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: Id,
    execute: (organizationId) => sql`
      SELECT id FROM resources r WHERE organization_id = ${organizationId} AND owner_user_id IS NULL
    `,
  });
  const sharedIds = Effect.fn("ResourceStore.sharedIds")(function* (organizationId: Session.OrganizationId) {
    return (yield* findSharedIds(organizationId)).map((row) => row.id);
  }, Database.failsAs("ResourceStore.sharedIds"));

  const findUsingSource = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, sourceId: Skill.SkillSourceId }),
    Result: Id,
    execute: ({ organizationId, sourceId }) => sql`
      SELECT id FROM resources r
      WHERE organization_id = ${organizationId} AND kind = 'skill' AND spec ->> 'sourceId' = ${sourceId}
      ORDER BY id
    `,
  });
  const usingSource = Effect.fn("ResourceStore.usingSource")(function* (source: {
    readonly organizationId: Session.OrganizationId;
    readonly sourceId: Skill.SkillSourceId;
  }) {
    return (yield* findUsingSource(source)).map((row) => row.id);
  }, Database.failsAs("ResourceStore.usingSource"));

  const insert = Effect.fn("ResourceStore.insert")(function* (resource: NewResource) {
    const spec = yield* encodeSpecJson(resource.spec);
    const labels = yield* encodeLabelsJson(resource.labels);
    const inserted = yield* decodeIds(
      yield* sql`
        INSERT INTO resources
          (organization_id, id, kind, name, description, spec, owner_user_id, draft, labels)
        VALUES (${resource.organizationId}, ${resource.id}, ${Resource.kindOf(resource.spec)}, ${resource.name},
                ${resource.description}, ${spec}::jsonb, ${resource.ownerId}, ${resource.draft}, ${labels}::jsonb)
        ON CONFLICT DO NOTHING
        RETURNING id
      `,
    );
    return inserted.length > 0;
  }, Database.failsAs("ResourceStore.insert"));

  const update = Effect.fn("ResourceStore.update")(function* (change: ResourceChange) {
    const spec = yield* encodeSpecJson(change.spec);
    const labels = change.labels === undefined ? undefined : yield* encodeLabelsJson(change.labels);
    const updated = yield* decodeIds(
      labels === undefined
        ? yield* sql`
            UPDATE resources
            SET name = ${change.name}, description = ${change.description}, spec = ${spec}::jsonb
            WHERE ${matches(change)}
            RETURNING id
          `
        : yield* sql`
            UPDATE resources
            SET name = ${change.name}, description = ${change.description}, spec = ${spec}::jsonb,
                labels = ${labels}::jsonb
            WHERE ${matches(change)}
            RETURNING id
          `,
    );
    return updated.length > 0;
  }, Database.failsAs("ResourceStore.update"));

  const lock = Effect.fn("ResourceStore.lock")(function* (key: ResourceKey) {
    const locked = yield* decodeIds(yield* sql`SELECT r.id FROM resources r WHERE ${matches(key)} FOR UPDATE`);
    return locked.length > 0;
  }, Database.failsAs("ResourceStore.lock"));

  const finishDraft = Effect.fn("ResourceStore.finishDraft")(function* (key: ResourceKey) {
    yield* sql`UPDATE resources SET draft = false WHERE ${matches(key)}`;
  }, Database.failsAs("ResourceStore.finishDraft"));

  const share = Effect.fn("ResourceStore.share")(function* (key: ResourceKey) {
    yield* sql`UPDATE resources SET owner_user_id = NULL, draft = false WHERE ${matches(key)}`;
  }, Database.failsAs("ResourceStore.share"));

  const remove = Effect.fn("ResourceStore.delete")(function* (key: ResourceKey) {
    return (yield* deleteWhere(matches(key))) > 0;
  }, Database.failsAs("ResourceStore.delete"));

  const deleteOwnedBy = Effect.fn("ResourceStore.deleteOwnedBy")(
    (owner: { readonly organizationId: Session.OrganizationId; readonly userId: Session.UserId }) =>
      deleteWhere(sql`organization_id = ${owner.organizationId} AND owner_user_id = ${owner.userId}`),
    Database.failsAs("ResourceStore.deleteOwnedBy"),
  );

  const deleteDeparted = deleteWhere(
    sql`owner_user_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM members m
      WHERE m.organization_id = resources.organization_id AND m.user_id = resources.owner_user_id
    )`,
  ).pipe(Database.failsAs("ResourceStore.deleteDeparted"), Effect.withSpan("ResourceStore.deleteDeparted"));

  const recordInstructionVersion = Effect.fn("ResourceStore.recordInstructionVersion")(function* ({
    organizationId,
    resourceId,
    snapshot,
    author,
    message,
  }: NewInstructionVersion) {
    yield* sql`
      INSERT INTO instruction_versions
        (organization_id, resource_id, version, name, description, content, sort_order, author_id, author_name, message)
      VALUES (
        ${organizationId},
        ${resourceId},
        COALESCE((
          SELECT MAX(version) FROM instruction_versions v
          WHERE v.organization_id = ${organizationId} AND v.resource_id = ${resourceId}
        ), 0) + 1,
        ${snapshot.name},
        ${snapshot.description},
        ${snapshot.content},
        ${snapshot.order},
        ${author?.id ?? null},
        ${author?.name ?? null},
        ${message}
      )
    `;
  }, Database.failsAs("ResourceStore.recordInstructionVersion"));

  const findInstructionVersions = SqlSchema.findAll({
    Request: Key,
    Result: InstructionVersionRow,
    execute: ({ organizationId, resourceId }) => sql`
      SELECT v.version, v.name, v.description, v.content, v.sort_order, v.author_id, v.author_name, v.message,
             v.created_at
      FROM instruction_versions v
      JOIN resources r ON r.organization_id = v.organization_id AND r.id = v.resource_id
      WHERE r.organization_id = ${organizationId} AND r.id = ${resourceId}
      ORDER BY v.version DESC
    `,
  });
  const instructionVersions = Effect.fn("ResourceStore.instructionVersions")(function* (key: ResourceKey) {
    const rows = yield* findInstructionVersions(key);
    return rows.map((row, index) => toInstructionVersion(row, index === 0));
  }, Database.failsAs("ResourceStore.instructionVersions"));

  const findSnapshot = SqlSchema.findOneOption({
    Request: Schema.Struct({ ...Key.fields, version: Resource.InstructionVersionNumber }),
    Result: SnapshotRow,
    execute: ({ organizationId, resourceId, version }) => sql`
      SELECT v.name, v.description, v.content, v.sort_order
      FROM instruction_versions v
      WHERE v.organization_id = ${organizationId} AND v.resource_id = ${resourceId} AND v.version = ${version}
    `,
  });
  const findInstructionVersion = Effect.fn("ResourceStore.findInstructionVersion")(function* (
    version: ResourceKey & { readonly version: number },
  ) {
    return Option.map(yield* findSnapshot(version), (row) => ({
      name: row.name,
      description: row.description,
      content: row.content,
      order: row.sort_order,
    }));
  }, Database.failsAs("ResourceStore.findInstructionVersion"));

  return ResourceStore.of({
    list,
    find,
    ids,
    sharedIds,
    usingSource,
    insert,
    update,
    lock,
    finishDraft,
    share,
    delete: remove,
    deleteOwnedBy,
    deleteDeparted,
    recordInstructionVersion,
    instructionVersions,
    findInstructionVersion,
  });
});

export const ResourceStoreLive = Layer.effect(ResourceStore, makeResourceStore());
