/**
 * What imports (`SkillSources`) and local saves (`LocalSkills`) share in storing skill versions: a source's advisory
 * lock, the blobs and manifest of a version, its `skill_versions` row, the skill resource made for it, and announcing
 * that a source serves other versions. The transaction is the caller's.
 */
import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as BlobStore from "./BlobStore.ts";
import type * as Database from "./Database.ts";
import * as EventBus from "./EventBus.ts";
import * as SkillTree from "./SkillTree.ts";

/** A file of a skill version to store. */
export interface File {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

/** A `skill_versions` row: one skill of a source's commit. */
export interface Version {
  readonly organizationId: string;
  readonly sourceId: string;
  readonly commit: string;
  readonly name: string;
  /** Its directory in the source: the repository path of an import, the name of a local skill. */
  readonly path: string;
  readonly manifestHash: string;
  readonly description: string;
  readonly frontmatter: McpSkills.Frontmatter;
  readonly fileCount: number;
  readonly totalSize: number;
  readonly origin: Skill.SkillOrigin | null;
}

export class SkillStore extends Context.Service<
  SkillStore,
  {
    /** Holds the source's advisory lock until the transaction ends, waiting for it. */
    readonly lock: (organizationId: string, sourceId: string) => Effect.Effect<void, Database.Failure>;
    /** Holds the source's advisory lock until the transaction ends; `false` when another one holds it. */
    readonly tryLock: (organizationId: string, sourceId: string) => Effect.Effect<boolean, Database.Failure>;
    /** Puts every file and then the version's manifest in the blob store; the manifest's hash names the version. */
    readonly putFiles: (files: ReadonlyArray<File>) => Effect.Effect<string, Database.Failure>;
    /** Records a version; one the commit has already is left as it is. */
    readonly insertVersion: (version: Version) => Effect.Effect<void, Database.Failure>;
    /**
     * Makes the skill resource of a source's skill, served under its own name: personal (`ownerId`) for a personal
     * source. Its ID is the skill's name, else made unique (`Resource.skillResourceId`).
     */
    readonly insertSkillResource: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skill: { readonly name: string; readonly description: string },
      ownerId: Session.UserId | null,
    ) => Effect.Effect<Resource.ResourceId, Database.Failure>;
    /** Announces that a source serves other versions now, so MCP connections list its skills again. */
    readonly announce: (organizationId: Session.OrganizationId, sourceId: Skill.SkillSourceId) => Effect.Effect<void>;
  }
>()("@agx-hub/server/SkillStore") {}

const lockKey = (organizationId: string, sourceId: string) => `agx-hub:skill-source:${organizationId}:${sourceId}`;

const FrontmatterJson = Schema.fromJsonString(McpSkills.Frontmatter);
const SpecJson = Schema.fromJsonString(Resource.ResourceSpec);

export const make = Effect.fn("SkillStore.make")(function* () {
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

export const layer: Layer.Layer<SkillStore, never, SqlClient.SqlClient | BlobStore.BlobStore | EventBus.EventBus> =
  Layer.effect(SkillStore, make());
