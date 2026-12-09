/**
 * What imports (`SkillSources`) and local saves (`LocalSkills`) share in storing skill versions: a source's advisory
 * lock, the blobs and manifest of a version, its `skill_versions` row, the skill resource made for it, and announcing
 * that a source serves other versions. The transaction is the caller's.
 */
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import type * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";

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
