import * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { SkillVersionStore, VersionRow } from "./SkillVersionStore.ts";
import type { Version } from "./SkillVersionStore.ts";

const selectVersions = `
  SELECT v.source_id, v.commit_sha, v.skill_name, v.path, v.manifest_hash, v.description, v.frontmatter,
         v.file_count, v.total_size::text AS total_size, v.origin_source_id, v.origin_skill_name, v.origin_commit
  FROM skill_versions v
`;

const encodeFrontmatterJson = Schema.encodeEffect(Schema.fromJsonString(McpSkills.Frontmatter));

export const makeSkillVersionStore = Effect.fn("makeSkillVersionStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const insert = Effect.fn("SkillVersionStore.insert")(function* (version: Version) {
    const frontmatter = yield* encodeFrontmatterJson(version.frontmatter);
    const origin = version.origin;
    yield* sql`
      INSERT INTO skill_versions (organization_id, source_id, commit_sha, skill_name, path, manifest_hash, description,
                                  frontmatter, file_count, total_size, origin_source_id, origin_skill_name,
                                  origin_commit)
      VALUES (${version.organizationId}, ${version.sourceId}, ${version.commit}, ${version.name}, ${version.path},
              ${version.manifestHash}, ${version.description}, ${frontmatter}::jsonb, ${version.fileCount},
              ${version.totalSize}, ${origin?.sourceId ?? null}, ${origin?.skillName ?? null}, ${origin?.commit ?? null})
      ON CONFLICT DO NOTHING
    `;
  }, Database.failsAs("SkillVersionStore.insert"));

  const listLocked = Effect.fn("SkillVersionStore.listLocked")(
    SqlSchema.findAll({
      Request: Schema.String,
      Result: VersionRow,
      execute: (organizationId) => sql`
        ${sql.literal(selectVersions)}
        JOIN skill_sources s ON s.organization_id = v.organization_id AND s.id = v.source_id AND s.locked_commit = v.commit_sha
        WHERE v.organization_id = ${organizationId}
        ORDER BY v.skill_name
      `,
    }),
    Database.failsAs("SkillVersionStore.listLocked"),
  );

  const listOfSource = Effect.fn("SkillVersionStore.listOfSource")(
    SqlSchema.findAll({
      Request: Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String }),
      Result: VersionRow,
      execute: ({ organizationId, sourceId }) => sql`
        ${sql.literal(selectVersions)}
        WHERE v.organization_id = ${organizationId} AND v.source_id = ${sourceId}
        ORDER BY v.skill_name
      `,
    }),
    Database.failsAs("SkillVersionStore.listOfSource"),
  );

  const listAt = Effect.fn("SkillVersionStore.listAt")(
    SqlSchema.findAll({
      Request: Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String, commit: Schema.String }),
      Result: VersionRow,
      execute: ({ organizationId, sourceId, commit }) => sql`
        ${sql.literal(selectVersions)}
        WHERE v.organization_id = ${organizationId} AND v.source_id = ${sourceId} AND v.commit_sha = ${commit}
        ORDER BY v.skill_name
      `,
    }),
    Database.failsAs("SkillVersionStore.listAt"),
  );

  const find = Effect.fn("SkillVersionStore.find")(
    SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: Schema.String,
        sourceId: Schema.String,
        commit: Schema.String,
        skillName: Schema.String,
      }),
      Result: VersionRow,
      execute: ({ organizationId, sourceId, commit, skillName }) => sql`
        ${sql.literal(selectVersions)}
        WHERE v.organization_id = ${organizationId} AND v.source_id = ${sourceId} AND v.commit_sha = ${commit}
          AND v.skill_name = ${skillName}
      `,
    }),
    Database.failsAs("SkillVersionStore.find"),
  );

  const manifestHashes = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ manifest_hash: Schema.String }),
    execute: () => sql`SELECT DISTINCT manifest_hash FROM skill_versions`,
  })(undefined).pipe(
    Effect.map((rows) => rows.map((row) => row.manifest_hash)),
    Database.failsAs("SkillVersionStore.manifestHashes"),
    Effect.withSpan("SkillVersionStore.manifestHashes"),
  );

  return SkillVersionStore.of({ insert, listLocked, listOfSource, listAt, find, manifestHashes });
});

export const SkillVersionStoreLive = Layer.effect(SkillVersionStore, makeSkillVersionStore());
