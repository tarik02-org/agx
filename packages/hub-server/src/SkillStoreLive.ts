import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as BlobStore from "./BlobStore.ts";
import * as EventBus from "./EventBus.ts";
import * as SkillTree from "./SkillTree.ts";
import { SkillStore } from "./SkillStore.ts";
import type { File, Version } from "./SkillStore.ts";

const lockKey = (organizationId: string, sourceId: string) => `agx-hub:skill-source:${organizationId}:${sourceId}`;

const FrontmatterJson = Schema.fromJsonString(McpSkills.Frontmatter);
const SpecJson = Schema.fromJsonString(Resource.ResourceSpec);

export const makeSkillStore = Effect.fn("makeSkillStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const blobs = yield* BlobStore.BlobStore;
  const events = yield* EventBus.EventBus;

  const lock = (organizationId: string, sourceId: string) =>
    Effect.asVoid(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey(organizationId, sourceId)}))`);

  const tryLock = (organizationId: string, sourceId: string) =>
    Effect.map(
      sql<{ locked: boolean }>`
        SELECT pg_try_advisory_xact_lock(hashtext(${lockKey(organizationId, sourceId)})) AS locked
      `,
      (rows) => rows[0]?.locked === true,
    );

  const putFiles = Effect.fn("SkillStore.putFiles")(function* (files: ReadonlyArray<File>) {
    const stored = yield* Effect.forEach(files, (file) =>
      Effect.map(blobs.put(file.bytes), (hash): Skill.ManifestFile => ({
        path: file.path,
        hash,
        size: file.bytes.byteLength,
        executable: file.executable,
      })),
    ).pipe(Effect.orDie);
    const manifest = yield* Schema.encodeEffect(SkillTree.ManifestJson)(SkillTree.manifestOf(stored));
    const hash: string = yield* blobs.put(new TextEncoder().encode(manifest)).pipe(Effect.orDie);
    return hash;
  });

  const insertVersion = Effect.fn("SkillStore.insertVersion")(function* (version: Version) {
    const frontmatter = yield* Schema.encodeEffect(FrontmatterJson)(version.frontmatter);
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
  });

  const insertSkillResource = Effect.fn("SkillStore.insertSkillResource")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skill: { readonly name: string; readonly description: string },
    ownerId: Session.UserId | null,
  ) {
    const spec = yield* Schema.encodeEffect(SpecJson)(
      Resource.ResourceSpec.cases.Skill.make({ sourceId, skillName: skill.name, servedName: skill.name }),
    );
    const taken = yield* sql<{ id: string }>`
      SELECT id FROM resources r WHERE organization_id = ${organizationId}
    `;
    const resourceId = Resource.skillResourceId(sourceId, skill.name, new Set(taken.map((row) => row.id)));
    yield* sql`
      INSERT INTO resources (organization_id, id, kind, name, description, spec, owner_user_id)
      VALUES (${organizationId}, ${resourceId}, 'skill', ${skill.name}, ${skill.description.slice(0, 2000)},
              ${spec}::jsonb, ${ownerId})
    `;
    return resourceId;
  });

  const announce = (organizationId: Session.OrganizationId, sourceId: Skill.SkillSourceId) =>
    events.publish(EventBus.Event.cases.SkillSourceUpdated.make({ organizationId, sourceId }));

  return SkillStore.of({ lock, tryLock, putFiles, insertVersion, insertSkillResource, announce });
});

export const SkillStoreLive: Layer.Layer<
  SkillStore,
  never,
  SqlClient.SqlClient | BlobStore.BlobStore | EventBus.EventBus
> = Layer.effect(SkillStore, makeSkillStore());
