import type * as Skill from "@agx-hub/domain/Skill";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as BlobStore from "./BlobStore.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";

/** The hub's own failures: a query, decoding or encoding our values, a corrupted blob (see `SkillSources`). */
type Failure = Database.DatabaseError | Schema.SchemaError | Encryption.OpenFailure | BlobStore.BlobIntegrityError;

const encodeYamlString = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

/** The `SKILL.md` a new skill starts from. */
export const templateOf = (name: string, description: string) =>
  Effect.map(
    // A JSON string is a YAML double-quoted scalar, so any description stays one value.
    encodeYamlString(description),
    (quoted) =>
      [
        "---",
        `name: ${name}`,
        `description: ${quoted}`,
        "---",
        "",
        `# ${name}`,
        "",
        "When to use this skill, and the steps to follow.",
        "",
      ].join("\n"),
  );

/** A new skill: where it goes, its name, the first version's message and files. */
export interface NewSkill {
  readonly target: Skill.LocalTarget;
  readonly name: Resource.SkillName;
  readonly message: string;
  readonly files: ReadonlyArray<Skill.DraftFile>;
}

export interface NewSkillCreated {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: Resource.SkillName;
  readonly commit: Skill.CommitSha;
  readonly resourceId: Resource.ResourceId | null;
}

/**
 * Local skill sources: skills kept in agx hub and edited there. Every change is a commit of the source (a row of
 * `skill_imports` named by a SHA-256 agx hub makes up, with its author and message) holding a version of each of its
 * skills, and moves the lock to it, so history, serving and rollback work as for Git sources. A fork is a skill
 * copied from any version into a local source, remembering where it came from (`Skill.SkillOrigin`).
 */
export class LocalSkills extends Context.Service<
  LocalSkills,
  {
    /** Adds a local source; `creator`'s personal one when the request asks for that. */
    readonly createSource: (
      organizationId: Session.OrganizationId,
      request: Skill.CreateLocalSource,
      creator?: Session.UserId | null,
    ) => Effect.Effect<Skill.SkillSource, Skill.SkillSourceIdTaken | Failure>;
    /**
     * Adds a skill with its first version, in one transaction with the new source it goes into (`creator`'s personal
     * one) and, when `options.resource` is given, with a skill resource for it (the source owner's personal one for a
     * personal source), which `options.resource` then gets to act on in the same transaction: a failure anywhere
     * leaves nothing behind.
     */
    readonly createSkill: <E = never>(
      organizationId: Session.OrganizationId,
      author: Skill.VersionAuthor,
      request: NewSkill,
      options: {
        readonly creator: Session.UserId | null;
        readonly resource?: ((resourceId: Resource.ResourceId) => Effect.Effect<void, E>) | undefined;
      },
    ) => Effect.Effect<
      NewSkillCreated,
      | Skill.SkillSourceNotFound
      | Skill.SkillSourceNotLocal
      | Skill.SkillSourceIdTaken
      | Skill.SkillExists
      | Skill.SkillInvalid
      | E
      | Failure
    >;
    /** Stores a new version of a skill; fails when the skill changed since `request.baseCommit`. */
    readonly save: (
      organizationId: Session.OrganizationId,
      author: Skill.VersionAuthor,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
      request: Skill.SaveSkill,
    ) => Effect.Effect<
      Skill.SkillDetail,
      | Skill.SkillSourceNotFound
      | Skill.SkillSourceNotLocal
      | Skill.SkillVersionNotFound
      | Skill.SkillEditConflict
      | Skill.SkillInvalid
      | Failure
    >;
    /** Rolls a skill back: a new version with the files and fork point of an earlier one. */
    readonly restore: (
      organizationId: Session.OrganizationId,
      author: Skill.VersionAuthor,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
      request: Skill.RestoreSkill,
    ) => Effect.Effect<
      Skill.SkillDetail,
      Skill.SkillSourceNotFound | Skill.SkillSourceNotLocal | Skill.SkillVersionNotFound | Failure
    >;
    /** Removes a skill from the source's next commit; its history stays. */
    readonly remove: (
      organizationId: Session.OrganizationId,
      author: Skill.VersionAuthor,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
    ) => Effect.Effect<
      void,
      Skill.SkillSourceNotFound | Skill.SkillSourceNotLocal | Skill.SkillVersionNotFound | Failure
    >;
    /**
     * Copies a version of any source's skill into a local source, creating the source when asked to: `creator`'s
     * personal one when given. The fork's resource is personal when its source is.
     */
    readonly fork: (
      organizationId: Session.OrganizationId,
      author: Skill.VersionAuthor,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
      request: Skill.ForkSkill,
      creator?: Session.UserId | null,
    ) => Effect.Effect<
      Skill.Forked,
      | Skill.SkillSourceNotFound
      | Skill.SkillVersionNotFound
      | Skill.SkillSourceNotLocal
      | Skill.SkillSourceIdTaken
      | Skill.SkillExists
      | Skill.SkillInvalid
      | Failure
    >;
    /** How a fork's locked version stands against its origin; `null` for a skill that is no fork. */
    readonly upstream: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
    ) => Effect.Effect<Skill.UpstreamStatus | null, Skill.SkillSourceNotFound | Skill.SkillVersionNotFound | Failure>;
    /** The problems serving would find in a `SKILL.md`, by the SDK parser imports use. */
    readonly validate: (request: Skill.ValidateSkill) => Effect.Effect<Skill.SkillValidation>;
  }
>()("@agx-hub/server/LocalSkills") {}
