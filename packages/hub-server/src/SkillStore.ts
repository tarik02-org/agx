/**
 * What imports (`SkillSources`) and local saves (`LocalSkills`) share in storing skill versions beyond their rows
 * (`SkillSourceStore`, `SkillVersionStore`): the blobs and manifest of a version, the skill resource made for it, and
 * announcing that a source serves other versions. The transaction is the caller's.
 */
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";

/** A file of a skill version to store. */
export interface File {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

export class SkillStore extends Context.Service<
  SkillStore,
  {
    /** Puts every file and then the version's manifest in the blob store; the manifest's hash names the version. */
    readonly putFiles: (
      files: ReadonlyArray<File>,
    ) => Effect.Effect<string, Database.DatabaseError | Schema.SchemaError>;
    /**
     * Makes the skill resource of a source's skill, served under its own name: personal (`ownerId`) for a personal
     * source. Its ID is the skill's name, else made unique (`Resource.skillResourceId`).
     */
    readonly insertSkillResource: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skill: { readonly name: string; readonly description: string },
      ownerId: Session.UserId | null,
    ) => Effect.Effect<Resource.ResourceId, Database.DatabaseError>;
    /** Announces that a source serves other versions now, so MCP connections list its skills again. */
    readonly announce: (organizationId: Session.OrganizationId, sourceId: Skill.SkillSourceId) => Effect.Effect<void>;
  }
>()("@agx-hub/server/SkillStore") {}
