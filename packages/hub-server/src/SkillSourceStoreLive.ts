import * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { ImportRow, SkillSourceStore, SourceRow } from "./SkillSourceStore.ts";
import type { CommitKey, SourceKey } from "./SkillSourceStore.ts";

/** Every column a `SourceRow` needs, with the ref of the locked import. */
const selectSources = `
  SELECT s.id, s.name, s.kind, s.owner_user_id, s.repository_url, s.subpath, s.policy, s.ref,
         (SELECT c.id FROM upstream_credentials c WHERE c.id = s.credential_id) AS credential_id, s.locked_commit,
         i.resolved_ref AS locked_ref, s.latest_commit, s.last_checked_at, s.last_check_error, s.created_at,
         s.updated_at
  FROM skill_sources s
  LEFT JOIN skill_imports i ON i.organization_id = s.organization_id AND i.source_id = s.id AND i.commit_sha = s.locked_commit
`;

const lockKey = ({ organizationId, sourceId }: SourceKey) => `agx-hub:skill-source:${organizationId}:${sourceId}`;

const SourceKeySchema = Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String });
const CommitKeySchema = Schema.Struct({
  organizationId: Schema.String,
  sourceId: Schema.String,
  commit: Schema.String,
});
const encodeProblemsJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Skill.ImportProblem)));

export const makeSkillSourceStore = Effect.fn("makeSkillSourceStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const list = Effect.fn("SkillSourceStore.list")(
    SqlSchema.findAll({
      Request: Schema.String,
      Result: SourceRow,
      execute: (organizationId) => sql`
        ${sql.literal(selectSources)} WHERE s.organization_id = ${organizationId} ORDER BY s.id
      `,
    }),
    Database.failsAs("SkillSourceStore.list"),
  );

  const find = Effect.fn("SkillSourceStore.find")(
    SqlSchema.findOneOption({
      Request: SourceKeySchema,
      Result: SourceRow,
      execute: ({ organizationId, sourceId }) => sql`
        ${sql.literal(selectSources)} WHERE s.organization_id = ${organizationId} AND s.id = ${sourceId}
      `,
    }),
    Database.failsAs("SkillSourceStore.find"),
  );

  const findTracking = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ organization_id: Session.OrganizationId, id: Skill.SkillSourceId }),
    execute: () => sql`
      SELECT organization_id, id FROM skill_sources s WHERE kind = 'git' AND policy <> 'pinned'
      ORDER BY last_checked_at NULLS FIRST, organization_id, id
    `,
  });

  const listTracking = findTracking(undefined).pipe(
    Effect.map((rows) => rows.map((row): SourceKey => ({ organizationId: row.organization_id, sourceId: row.id }))),
    Database.failsAs("SkillSourceStore.listTracking"),
    Effect.withSpan("SkillSourceStore.listTracking"),
  );

  const insertRow = SqlSchema.findAll({
    Request: Schema.Struct({
      organizationId: Schema.String,
      sourceId: Schema.String,
      kind: Skill.SourceKind,
      name: Schema.String,
      ownerId: Schema.NullOr(Schema.String),
      repositoryUrl: Schema.NullOr(Schema.String),
      subpath: Schema.String,
      policy: Schema.NullOr(Skill.UpdatePolicy),
      ref: Schema.NullOr(Schema.String),
      credentialId: Schema.NullOr(Schema.String),
    }),
    Result: Schema.Struct({ id: Schema.String }),
    execute: (row) => sql`
      INSERT INTO skill_sources
        (organization_id, id, kind, name, owner_user_id, repository_url, subpath, policy, ref, credential_id)
      VALUES (${row.organizationId}, ${row.sourceId}, ${row.kind}, ${row.name}, ${row.ownerId}, ${row.repositoryUrl},
              ${row.subpath}, ${row.policy}, ${row.ref}, ${row.credentialId})
      ON CONFLICT DO NOTHING
      RETURNING id
    `,
  });

  const insert = Effect.fn("SkillSourceStore.insert")(function* (
    source: SourceKey & {
      readonly name: string;
      readonly ownerId: Session.UserId | null;
      readonly git: Skill.SourceSpec | null;
    },
  ) {
    const { git } = source;
    const inserted = yield* insertRow({
      organizationId: source.organizationId,
      sourceId: source.sourceId,
      kind: git === null ? "local" : "git",
      name: source.name,
      ownerId: source.ownerId,
      repositoryUrl: git?.repositoryUrl ?? null,
      subpath: git?.subpath ?? "",
      policy: git?.policy ?? null,
      ref: git?.ref ?? null,
      credentialId: git?.credentialId ?? null,
    });
    return inserted.length > 0;
  }, Database.failsAs("SkillSourceStore.insert"));

  const rename = Effect.fn("SkillSourceStore.rename")(
    ({ organizationId, sourceId }: SourceKey, name: string) =>
      sql`
        UPDATE skill_sources SET name = ${name}
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.rename"),
  );

  const updateSpec = Effect.fn("SkillSourceStore.updateSpec")(
    ({ organizationId, sourceId }: SourceKey, spec: Skill.SourceSpec) =>
      sql`
        UPDATE skill_sources
        SET subpath = ${spec.subpath}, policy = ${spec.policy}, ref = ${spec.ref}, credential_id = ${spec.credentialId}
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.updateSpec"),
  );

  const lockTo = Effect.fn("SkillSourceStore.lockTo")(
    ({ organizationId, sourceId, commit }: CommitKey) =>
      sql`
        UPDATE skill_sources
        SET locked_commit = ${commit}, latest_commit = ${commit}, last_checked_at = now(), last_check_error = NULL
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.lockTo"),
  );

  const recordLatest = Effect.fn("SkillSourceStore.recordLatest")(
    ({ organizationId, sourceId, commit }: CommitKey) =>
      sql`
        UPDATE skill_sources
        SET latest_commit = ${commit}, last_checked_at = now(), last_check_error = NULL
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.recordLatest"),
  );

  const recordError = Effect.fn("SkillSourceStore.recordError")(
    ({ organizationId, sourceId }: SourceKey, message: string) =>
      sql`
        UPDATE skill_sources SET last_checked_at = now(), last_check_error = ${message}
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.recordError"),
  );

  const rollback = Effect.fn("SkillSourceStore.rollback")(
    ({ organizationId, sourceId, commit }: CommitKey) =>
      sql`
        UPDATE skill_sources SET locked_commit = ${commit}
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.rollback"),
  );

  const advance = Effect.fn("SkillSourceStore.advance")(
    ({ organizationId, sourceId, commit }: CommitKey) =>
      sql`
        UPDATE skill_sources SET locked_commit = ${commit}, latest_commit = ${commit}
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.advance"),
  );

  const remove = Effect.fn("SkillSourceStore.remove")(
    ({ organizationId, sourceId }: SourceKey) =>
      sql`
        DELETE FROM skill_sources
        WHERE organization_id = ${organizationId} AND id = ${sourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.remove"),
  );

  const listImports = Effect.fn("SkillSourceStore.listImports")(
    SqlSchema.findAll({
      Request: SourceKeySchema,
      Result: ImportRow,
      execute: ({ organizationId, sourceId }) => sql`
        SELECT commit_sha, resolved_ref, problems, imported_at, author_id, author_name, message
        FROM skill_imports i
        WHERE organization_id = ${organizationId} AND source_id = ${sourceId}
        ORDER BY seq DESC
      `,
    }),
    Database.failsAs("SkillSourceStore.listImports"),
  );

  const findImport = SqlSchema.findAll({
    Request: CommitKeySchema,
    Result: Schema.Struct({ found: Schema.Finite }),
    execute: ({ organizationId, sourceId, commit }) => sql`
      SELECT 1 AS found FROM skill_imports i
      WHERE organization_id = ${organizationId} AND source_id = ${sourceId} AND commit_sha = ${commit}
    `,
  });

  const hasImport = Effect.fn("SkillSourceStore.hasImport")(
    (key: CommitKey) => Effect.map(findImport(key), (rows) => rows.length > 0),
    Database.failsAs("SkillSourceStore.hasImport"),
  );

  const insertImport = Effect.fn("SkillSourceStore.insertImport")(function* ({
    organizationId,
    sourceId,
    commit,
    resolvedRef,
    problems,
  }: CommitKey & { readonly resolvedRef: string; readonly problems: ReadonlyArray<Skill.ImportProblem> }) {
    yield* sql`
        INSERT INTO skill_imports (organization_id, source_id, commit_sha, resolved_ref, problems)
        VALUES (${organizationId}, ${sourceId}, ${commit}, ${resolvedRef},
                ${yield* encodeProblemsJson(problems)}::jsonb)
        ON CONFLICT DO NOTHING
      `;
  }, Database.failsAs("SkillSourceStore.insertImport"));

  const insertLocalCommit = Effect.fn("SkillSourceStore.insertLocalCommit")(
    ({
      organizationId,
      sourceId,
      commit,
      author,
      message,
    }: CommitKey & { readonly author: Skill.VersionAuthor; readonly message: string | null }) =>
      sql`
        INSERT INTO skill_imports (organization_id, source_id, commit_sha, resolved_ref, author_id, author_name, message)
        VALUES (${organizationId}, ${sourceId}, ${commit}, 'local', ${author.id}, ${author.name}, ${message})
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.insertLocalCommit"),
  );

  const removeImport = Effect.fn("SkillSourceStore.removeImport")(
    ({ organizationId, sourceId, commit }: CommitKey) =>
      sql`
        DELETE FROM skill_imports
        WHERE organization_id = ${organizationId} AND source_id = ${sourceId} AND commit_sha = ${commit}
      `.pipe(Effect.asVoid),
    Database.failsAs("SkillSourceStore.removeImport"),
  );

  const lock = Effect.fn("SkillSourceStore.lock")(
    (key: SourceKey) => Effect.asVoid(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey(key)}))`),
    Database.failsAs("SkillSourceStore.lock"),
  );

  const findTryLock = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ locked: Schema.Boolean }),
    execute: (key) => sql`SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS locked`,
  });

  const tryLock = Effect.fn("SkillSourceStore.tryLock")(
    (key: SourceKey) => Effect.map(findTryLock(lockKey(key)), (found) => Option.exists(found, (row) => row.locked)),
    Database.failsAs("SkillSourceStore.tryLock"),
  );

  return SkillSourceStore.of({
    list,
    find,
    listTracking,
    insert,
    rename,
    updateSpec,
    lockTo,
    recordLatest,
    recordError,
    rollback,
    advance,
    remove,
    listImports,
    hasImport,
    insertImport,
    insertLocalCommit,
    removeImport,
    lock,
    tryLock,
  });
});

export const SkillSourceStoreLive = Layer.effect(SkillSourceStore, makeSkillSourceStore());
