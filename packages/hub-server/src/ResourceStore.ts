import { Resource, Session } from "@agx-hub/domain";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import * as CredentialStore from "./CredentialStore.ts";
import * as Live from "./Live.ts";
import * as MemberAccess from "./MemberAccess.ts";
import type * as Database from "./Database.ts";

type Failure = Database.Failure;

// A shared credential goes to whoever a server applies to, sent to the server's URL; a personal server's owner points
// that URL anywhere, so a shared credential on one would hand them the organization's secret.
const refuseSharedOnPersonal = (spec: Resource.ResourceSpec, ownerId: Session.UserId | null) =>
  ownerId !== null && Resource.ResourceSpec.guards.McpServer(spec) && Resource.sharedCredentialIds(spec.auth).length > 0
    ? Effect.fail(
        new Session.Forbidden({
          message:
            "A personal MCP server cannot use a shared credential; an owner or admin shares it with a team or everyone first",
        }),
      )
    : Effect.void;

const ResourceRow = Schema.Struct({
  id: Resource.ResourceId,
  name: Schema.String,
  description: Schema.String,
  spec: Schema.Unknown,
  owner_user_id: Schema.NullOr(Session.UserId),
  draft: Schema.Boolean,
  tags: Schema.Array(Resource.Tag),
  /** A skill resource's source, for its automatic tag: its ID, and its repository unless it is local. */
  source_id: Schema.NullOr(Schema.String),
  source_repository: Schema.NullOr(Schema.String),
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});

const resourceColumns = `r.id, r.name, r.description, r.spec, r.owner_user_id, r.draft, r.tags,
  s.id AS source_id, s.repository_url AS source_repository, r.created_at, r.updated_at`;

/** Resources with the skill source a skill resource names, if it exists. */
const resourcesJoined = `${Live.resources} r LEFT JOIN ${Live.skillSources} s
  ON s.organization_id = r.organization_id AND r.kind = 'Skill' AND s.id = r.spec ->> 'sourceId'`;

const TagsJson = Schema.fromJsonString(Resource.Tags);

const SpecJson = Schema.fromJsonString(Resource.ResourceSpec);
const decodeSpec = Schema.decodeUnknownEffect(Resource.ResourceSpec);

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

const nonEmptyMessage = (message: string | undefined): string | null => {
  const trimmed = message?.trim();
  return trimmed === undefined || trimmed.length === 0 ? null : trimmed;
};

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

/**
 * Deletes the resources `which` picks with the connections and shared credentials of each, answering how many there
 * were. Pending approvals of their tools go: nobody could decide them any more. The rules they leave without targets
 * are the caller's to drop (`RuleStore.dropEmptyRules`).
 */
export const softDelete = Effect.fn("ResourceStore.softDelete")(function* (
  sql: SqlClient.SqlClient,
  which: Statement.Fragment,
) {
  const deleted = yield* sql<{ key: string }>`
    UPDATE resources SET deleted_at = now() WHERE deleted_at IS NULL AND ${which} RETURNING key::text
  `;
  const keys = deleted.map((row) => row.key);
  if (keys.length > 0) {
    yield* CredentialStore.softDelete(sql, sql`resource_key IN ${sql.in(keys)}`);
    yield* sql`DELETE FROM tool_approvals WHERE status = 'pending' AND resource_key IN ${sql.in(keys)}`;
  }
  return keys.length;
});

/** What resources need of the rules: deleting a resource drops the rules it left without targets. */
export interface Dependencies {
  readonly dropEmptyRules: (organizationId: Session.OrganizationId) => Effect.Effect<void, Failure>;
}

/** An organization's resources, read and changed as a member, with the member's permissions checked. */
export const make = Effect.fn("ResourceStore.make")(function* ({ dropEmptyRules }: Dependencies) {
  const sql = yield* SqlClient.SqlClient;

  const findResources = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: ResourceRow,
    execute: (organizationId) => sql`
      SELECT ${sql.literal(resourceColumns)} FROM ${sql.literal(resourcesJoined)}
      WHERE r.organization_id = ${organizationId} ORDER BY r.id
    `,
  });

  const findResource = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, resourceId: Resource.ResourceId }),
    Result: ResourceRow,
    execute: ({ organizationId, resourceId }) => sql`
      SELECT ${sql.literal(resourceColumns)} FROM ${sql.literal(resourcesJoined)}
      WHERE r.organization_id = ${organizationId} AND r.id = ${resourceId}
    `,
  });

  const toResource = Effect.fn("Configuration.toResource")(function* (row: typeof ResourceRow.Type) {
    const spec = yield* decodeSpec(row.spec);
    const resource: Resource.Resource = {
      id: row.id,
      name: row.name,
      description: row.description,
      spec,
      ownerId: row.owner_user_id,
      draft: row.draft,
      tags: row.tags,
      autoTags: Resource.autoTags(
        spec,
        row.source_id === null ? null : { id: row.source_id, repositoryUrl: row.source_repository },
      ),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return resource;
  });

  const listResources = Effect.fn("Configuration.listResources")(function* (organizationId: Session.OrganizationId) {
    const rows = yield* findResources(organizationId);
    return yield* Effect.forEach(rows, (row) => toResource(row));
  });

  const getResource = Effect.fn("Configuration.getResource")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
  ) {
    const found = yield* findResource({ organizationId, resourceId });
    if (Option.isNone(found)) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    return yield* toResource(found.value);
  });

  const lookupAuthor = Effect.fn("Configuration.lookupAuthor")(function* (userId: Session.UserId | null) {
    if (userId === null) {
      return null;
    }
    const rows = yield* sql<{ name: string | null }>`
      SELECT COALESCE(NULLIF(name, ''), email, id) AS name FROM users WHERE id = ${userId}
    `;
    const found = rows[0];
    return found === undefined ? null : { id: userId, name: found.name ?? userId };
  });

  const recordInstructionVersion = Effect.fn("Configuration.recordInstructionVersion")(function* (
    resourceKey: string,
    snapshot: {
      readonly name: string;
      readonly description: string;
      readonly content: string;
      readonly order: number;
    },
    actorUserId: Session.UserId | null,
    message: string | null,
  ) {
    const author = yield* lookupAuthor(actorUserId);
    yield* sql`
      INSERT INTO instruction_versions
        (resource_key, version, name, description, content, sort_order, author_id, author_name, message)
      VALUES (
        ${resourceKey}::bigint,
        COALESCE((SELECT MAX(version) FROM ${sql.literal(Live.instructionVersions)} v WHERE v.resource_key = ${resourceKey}::bigint), 0) + 1,
        ${snapshot.name},
        ${snapshot.description},
        ${snapshot.content},
        ${snapshot.order},
        ${author?.id ?? null},
        ${author?.name ?? null},
        ${message}
      )
    `;
  });

  const createResource = Effect.fn("Configuration.createResource")(function* (
    organizationId: Session.OrganizationId,
    request: Resource.CreateResource,
    ownerId: Session.UserId | null,
    actorUserId: Session.UserId | null,
  ) {
    yield* refuseSharedOnPersonal(request.spec, ownerId);
    const json = yield* Schema.encodeEffect(SpecJson)(request.spec);
    const draft = ownerId !== null && request.draft === true;
    const tags = yield* Schema.encodeEffect(TagsJson)(request.tags ?? []);
    const inserted = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ key: string }>`
          INSERT INTO resources
            (organization_id, id, kind, name, description, spec, owner_user_id, draft, tags)
          VALUES (${organizationId}, ${request.id}, ${request.spec._tag}, ${request.name}, ${request.description},
                  ${json}::jsonb, ${ownerId}, ${draft}, ${tags}::jsonb)
          ON CONFLICT DO NOTHING
          RETURNING key::text AS key
        `;
        const row = rows[0];
        if (row === undefined) {
          return null;
        }
        if (Resource.ResourceSpec.guards.Instructions(request.spec)) {
          yield* recordInstructionVersion(
            row.key,
            {
              name: request.name,
              description: request.description,
              content: request.spec.content,
              order: request.spec.order,
            },
            actorUserId,
            nonEmptyMessage(request.message),
          );
        }
        return row.key;
      }),
    );
    if (inserted === null) {
      return yield* new Resource.ResourceIdTaken({ resourceId: request.id });
    }
    return yield* getResource(organizationId, request.id).pipe(Effect.orDie);
  });

  const updateResource = Effect.fn("Configuration.updateResource")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
    request: Resource.UpdateResource,
    actorUserId: Session.UserId | null,
  ) {
    const current = yield* getResource(organizationId, resourceId);
    if (current.spec._tag !== request.spec._tag) {
      return yield* new Resource.ResourceKindChanged({ resourceId, kind: current.spec._tag });
    }
    yield* refuseSharedOnPersonal(request.spec, current.ownerId);
    const tags = yield* Schema.encodeEffect(TagsJson)(request.tags ?? current.tags);
    const json = yield* Schema.encodeEffect(SpecJson)(request.spec);
    const message = nonEmptyMessage(request.message);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ key: string }>`
          UPDATE resources
          SET name = ${request.name}, description = ${request.description}, spec = ${json}::jsonb, tags = ${tags}::jsonb
          WHERE organization_id = ${organizationId} AND id = ${resourceId} AND deleted_at IS NULL
          RETURNING key::text AS key
        `;
        const row = rows[0];
        if (
          row !== undefined &&
          Resource.ResourceSpec.guards.Instructions(request.spec) &&
          Resource.ResourceSpec.guards.Instructions(current.spec)
        ) {
          const changed =
            current.name !== request.name ||
            current.description !== request.description ||
            current.spec.content !== request.spec.content ||
            current.spec.order !== request.spec.order;
          if (changed || message !== null) {
            yield* recordInstructionVersion(
              row.key,
              {
                name: request.name,
                description: request.description,
                content: request.spec.content,
                order: request.spec.order,
              },
              actorUserId,
              message,
            );
          }
        }
      }),
    );
    return yield* getResource(organizationId, resourceId);
  });

  const removeResource = Effect.fn("Configuration.removeResource")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
  ) {
    const deleted = yield* sql.withTransaction(
      Effect.tap(softDelete(sql, sql`organization_id = ${organizationId} AND id = ${resourceId}`), () =>
        dropEmptyRules(organizationId),
      ),
    );
    if (deleted === 0) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
  });

  const visibleResources = Effect.fn("Configuration.visibleResources")(function* (member: MemberAccess.Member) {
    const all = yield* listResources(member.membership.id);
    const manages = MemberAccess.isManager(member.membership);
    return all.filter((resource) => MemberAccess.visibleTo(resource, member.userId, manages));
  });

  const visibleResource = Effect.fn("Configuration.visibleResource")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    const resource = yield* getResource(member.membership.id, resourceId);
    if (!MemberAccess.visibleTo(resource, member.userId, MemberAccess.isManager(member.membership))) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    return resource;
  });

  const changeableResource = Effect.fn("Configuration.changeableResource")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    const resource = yield* visibleResource(member, resourceId);
    if (!MemberAccess.mayChange(resource, member.userId, MemberAccess.isManager(member.membership))) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change the organization's resources" });
    }
    return resource;
  });

  /**
   * Fails unless the member sees the source a skill resource names (`SkillSources.visibleTo`): a personal source's
   * skills are served through a resource, so naming another member's would read their private repository. Only a
   * manager, who sees every source, makes one the organization's by sharing it.
   */
  const requireSourceVisible = Effect.fn("Configuration.requireSourceVisible")(function* (
    member: MemberAccess.Member,
    spec: Resource.ResourceSpec,
  ) {
    if (!Resource.ResourceSpec.guards.Skill(spec) || MemberAccess.isManager(member.membership)) {
      return;
    }
    const owners = yield* sql<{ owner_user_id: string | null }>`
      SELECT owner_user_id FROM ${sql.literal(Live.skillSources)} s
      WHERE organization_id = ${member.membership.id} AND id = ${spec.sourceId}
    `;
    const owner = owners[0]?.owner_user_id ?? null;
    if (owner !== null && owner !== member.userId) {
      return yield* new Session.Forbidden({ message: `There is no skill source ${spec.sourceId} you can use` });
    }
  });

  const createResourceAs = Effect.fn("Configuration.createResourceAs")(function* (
    member: MemberAccess.Member,
    request: Resource.CreateResource,
  ) {
    const personal = request.personal === true || request.draft === true;
    if (!personal) {
      yield* MemberAccess.requireManager(
        member,
        "Members add resources for themselves; owners and admins share them with others",
      );
    }
    yield* requireSourceVisible(member, request.spec);
    return yield* createResource(member.membership.id, request, personal ? member.userId : null, member.userId);
  });

  const updateResourceAs = Effect.fn("Configuration.updateResourceAs")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
    request: Resource.UpdateResource,
  ) {
    yield* changeableResource(member, resourceId);
    yield* requireSourceVisible(member, request.spec);
    return yield* updateResource(member.membership.id, resourceId, request, member.userId);
  });

  const findInstructionVersions = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, resourceId: Resource.ResourceId }),
    Result: InstructionVersionRow,
    execute: ({ organizationId, resourceId }) => sql`
      SELECT v.version, v.name, v.description, v.content, v.sort_order, v.author_id, v.author_name, v.message,
             v.created_at
      FROM ${sql.literal(Live.instructionVersions)} v
      JOIN ${sql.literal(Live.resources)} r ON r.key = v.resource_key
      WHERE r.organization_id = ${organizationId} AND r.id = ${resourceId}
      ORDER BY v.version DESC
    `,
  });

  const instructionHistory = Effect.fn("Configuration.instructionHistory")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    const resource = yield* visibleResource(member, resourceId);
    if (!Resource.ResourceSpec.guards.Instructions(resource.spec)) {
      return yield* new Session.InvalidRequest({ message: `Resource ${resourceId} is not instructions` });
    }
    const rows = yield* findInstructionVersions({ organizationId: member.membership.id, resourceId });
    return {
      resourceId,
      entries: rows.map((row, index) => toInstructionVersion(row, index === 0)),
    } satisfies Resource.InstructionHistory;
  });

  const rollbackInstruction = Effect.fn("Configuration.rollbackInstruction")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
    request: Resource.RollbackInstruction,
  ) {
    const resource = yield* changeableResource(member, resourceId);
    if (!Resource.ResourceSpec.guards.Instructions(resource.spec)) {
      return yield* new Session.InvalidRequest({ message: `Resource ${resourceId} is not instructions` });
    }
    const organizationId = member.membership.id;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked = yield* sql<{ key: string }>`
          SELECT r.key::text AS key FROM ${sql.literal(Live.resources)} r
          WHERE r.organization_id = ${organizationId} AND r.id = ${resourceId}
          FOR UPDATE
        `;
        const row = locked[0];
        if (row === undefined) {
          return yield* new Resource.ResourceNotFound({ resourceId });
        }
        const versions = yield* sql<{
          name: string;
          description: string;
          content: string;
          sort_order: number;
        }>`
          SELECT v.name, v.description, v.content, v.sort_order
          FROM ${sql.literal(Live.instructionVersions)} v
          WHERE v.resource_key = ${row.key}::bigint AND v.version = ${request.version}
        `;
        const target = versions[0];
        if (target === undefined) {
          return yield* new Resource.InstructionVersionNotFound({ resourceId, version: request.version });
        }
        const spec = Resource.ResourceSpec.cases.Instructions.make({
          content: target.content,
          order: target.sort_order,
        });
        const json = yield* Schema.encodeEffect(SpecJson)(spec);
        yield* sql`
          UPDATE resources
          SET name = ${target.name}, description = ${target.description}, spec = ${json}::jsonb
          WHERE key = ${row.key}::bigint AND deleted_at IS NULL
        `;
        yield* recordInstructionVersion(
          row.key,
          {
            name: target.name,
            description: target.description,
            content: target.content,
            order: target.sort_order,
          },
          member.userId,
          nonEmptyMessage(request.message) ?? `Rolled back to v${request.version}`,
        );
      }),
    );
    return yield* getResource(organizationId, resourceId);
  });

  const removeResourceAs = Effect.fn("Configuration.removeResourceAs")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    yield* changeableResource(member, resourceId);
    yield* removeResource(member.membership.id, resourceId);
  });

  return {
    listResources,
    getResource,
    visibleResources,
    visibleResource,
    changeableResource,
    createResourceAs,
    updateResourceAs,
    removeResourceAs,
    instructionHistory,
    rollbackInstruction,
  };
});
