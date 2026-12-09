/** The skill versions of each source's commits (`skill_versions`): one row per skill of a commit. */
import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import type * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Database from "./Database.ts";
import type * as SkillSourceStore from "./SkillSourceStore.ts";

export const VersionRow = Schema.Struct({
  source_id: Skill.SkillSourceId,
  commit_sha: Skill.CommitSha,
  skill_name: Resource.SkillName,
  path: Schema.String,
  manifest_hash: Schema.String,
  description: Schema.String,
  frontmatter: Schema.Record(Schema.String, Schema.Json),
  file_count: Schema.Finite,
  total_size: Schema.FiniteFromString,
  origin_source_id: Schema.NullOr(Skill.SkillSourceId),
  origin_skill_name: Schema.NullOr(Resource.SkillName),
  origin_commit: Schema.NullOr(Skill.CommitSha),
});
export type VersionRow = typeof VersionRow.Type;

/** A version to record: one skill of a source's commit. */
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

export class SkillVersionStore extends Context.Service<
  SkillVersionStore,
  {
    /** Records a version; one the commit has already is left as it is. */
    readonly insert: (version: Version) => Effect.Effect<void, Database.DatabaseError>;
    /** The versions every source of the organization is locked to, by skill name. */
    readonly listLocked: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<VersionRow>, Database.DatabaseError>;
    /** Every version of the source, by skill name. */
    readonly listOfSource: (
      key: SkillSourceStore.SourceKey,
    ) => Effect.Effect<ReadonlyArray<VersionRow>, Database.DatabaseError>;
    /** The versions of one commit of the source, by skill name. */
    readonly listAt: (
      key: SkillSourceStore.CommitKey,
    ) => Effect.Effect<ReadonlyArray<VersionRow>, Database.DatabaseError>;
    readonly find: (
      key: SkillSourceStore.CommitKey & { readonly skillName: string },
    ) => Effect.Effect<Option.Option<VersionRow>, Database.DatabaseError>;
    /** The manifest of every stored version, each once. */
    readonly manifestHashes: Effect.Effect<ReadonlyArray<string>, Database.DatabaseError>;
  }
>()("@agx-hub/server/SkillVersionStore") {}
