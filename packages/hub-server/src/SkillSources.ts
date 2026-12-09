import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import type * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as BlobStore from "./BlobStore.ts";
import type * as SkillTree from "./SkillTree.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";
import type * as SkillVersionStore from "./SkillVersionStore.ts";

/** The hub's own failures: a query, decoding or encoding our values, opening a credential to fetch with, a corrupted blob. */
export type Failure =
  | Database.DatabaseError
  | Schema.SchemaError
  | Encryption.OpenFailure
  | BlobStore.BlobIntegrityError;

export const originOf = (row: SkillVersionStore.VersionRow): Skill.SkillOrigin | null =>
  row.origin_source_id === null || row.origin_skill_name === null || row.origin_commit === null
    ? null
    : { sourceId: row.origin_source_id, skillName: row.origin_skill_name, commit: row.origin_commit };

/** A skill version a connection is served: the locked version of a source's skill. */
export interface ServedSkill {
  readonly sourceId: Skill.SkillSourceId;
  readonly name: Resource.SkillName;
  readonly description: string;
  readonly frontmatter: McpSkills.Frontmatter;
  readonly manifestHash: BlobStore.BlobHash;
}

/** A skill a skill resource names. */
export interface SkillRef {
  readonly sourceId: string;
  readonly skillName: string;
}

/** Who is asking about sources: a user, and whether they are an owner or admin of the organization. */
export interface Viewer {
  readonly userId: Session.UserId;
  readonly manager: boolean;
}

/**
 * Who sees a source: the organization's are everyone's; a personal one is its owner's and the owners' and admins'
 * (as `MemberAccess.visibleTo` has it for personal resources).
 */
export const visibleTo = (ownerId: Session.UserId | null, viewer: Viewer): boolean =>
  ownerId === null || ownerId === viewer.userId || viewer.manager;

// SAFETY: `BlobStore.put` returns lowercase hex SHA-256, which is what manifests and versions record.
export const asBlobHash = (hash: string) => hash as BlobStore.BlobHash;

/**
 * Skill sources of each organization: importing them from Git, their history and lock, and the skill versions they
 * serve. Imports and checks fetch first, outside any transaction, then record what they found in a short transaction
 * holding a PostgreSQL advisory lock on the source, so the writes to one source run one at a time across replicas.
 */
export class SkillSources extends Context.Service<
  SkillSources,
  {
    /** The organization's sources; with a `viewer`, only those they see (`visibleTo`). */
    readonly list: (
      organizationId: Session.OrganizationId,
      viewer?: Viewer,
    ) => Effect.Effect<ReadonlyArray<Skill.SkillSource>, Failure>;
    /**
     * The source, if `viewer` sees it (else `SkillSourceNotFound`) and, with `change`, may change it (else
     * `Forbidden`).
     */
    readonly access: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      viewer: Viewer,
      change: boolean,
    ) => Effect.Effect<Skill.SkillSource, Skill.SkillSourceNotFound | Session.Forbidden | Failure>;
    readonly get: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
    ) => Effect.Effect<Skill.SkillSourceDetail, Skill.SkillSourceNotFound | Failure>;
    /** Fails unless `viewer` may fetch with the credential: only owners and admins use a shared one. */
    readonly mayUseCredential: (
      organizationId: Session.OrganizationId,
      viewer: Viewer,
      credentialId: string | null,
    ) => Effect.Effect<void, Session.Forbidden | Failure>;
    /** What importing `spec` now would find, without storing anything; `owner` is whose source it would be. */
    readonly preview: (
      organizationId: Session.OrganizationId,
      spec: Skill.SourceSpec,
      owner?: Session.UserId | null,
    ) => Effect.Effect<Skill.SkillSourcePreview, Skill.SkillImportFailed | Failure>;
    /**
     * Adds the source as `viewer` and imports it; nothing is stored when the import fails or finds no skill. It is
     * `viewer`'s personal source when asked to be, or when its credential is personal; then its skill resources are
     * theirs too. Members only make personal sources, and only owners and admins fetch with a shared credential.
     */
    readonly create: (
      organizationId: Session.OrganizationId,
      request: Skill.CreateSkillSource,
      viewer: Viewer,
    ) => Effect.Effect<
      Skill.SkillSource,
      Skill.SkillSourceIdTaken | Skill.SkillImportFailed | Session.Forbidden | Failure
    >;
    /**
     * Renames the source and changes what a Git source imports. A new ref, subpath or policy is resolved and imported
     * before anything is stored, and the lock moves to that import, pinned or not; a commit imported before under
     * another subpath is imported again. A new credential alone is tried with `git ls-remote` and keeps the lock.
     * Nothing changes when the import fails or finds no skill.
     */
    readonly update: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      request: Skill.UpdateSkillSource,
    ) => Effect.Effect<
      Skill.SkillSource,
      Skill.SkillSourceNotFound | Skill.SkillSourceNotGit | Skill.SkillImportFailed | Failure
    >;
    readonly remove: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
    ) => Effect.Effect<void, Skill.SkillSourceNotFound | Skill.SkillSourceInUse | Failure>;
    /**
     * Resolves the source's ref and, when it names a commit other than the last check's, imports it and moves the lock
     * there. A pinned source only records where its ref points now (`latestCommit`); its lock stays. A failure is
     * recorded on the source (`lastCheckError`) and the lock stays.
     */
    readonly check: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
    ) => Effect.Effect<
      Skill.SkillSource,
      Skill.SkillSourceNotFound | Skill.SkillImportFailed | Skill.SkillSourceNotGit | Failure
    >;
    /** Checks every source that is not pinned, in every organization, logging failures. */
    readonly checkAll: Effect.Effect<void, Failure>;
    /** Moves the lock to an earlier import; it holds until the ref moves past the commit it was on. */
    readonly rollback: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      commit: Skill.CommitSha,
    ) => Effect.Effect<
      Skill.SkillSource,
      Skill.SkillSourceNotFound | Skill.SkillVersionNotFound | Skill.SkillSourceNotGit | Failure
    >;
    readonly skill: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
      commit: Option.Option<Skill.CommitSha>,
    ) => Effect.Effect<Skill.SkillDetail, Skill.SkillSourceNotFound | Skill.SkillVersionNotFound | Failure>;
    /** Every file of a skill version, with the text of text files. */
    readonly contents: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
      commit: Option.Option<Skill.CommitSha>,
    ) => Effect.Effect<Skill.SkillContents, Skill.SkillSourceNotFound | Skill.SkillVersionNotFound | Failure>;
    /** The versions of one skill: the commits where its files or fork point changed, newest first. */
    readonly history: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skillName: Resource.SkillName,
    ) => Effect.Effect<Skill.SkillHistory, Skill.SkillSourceNotFound | Skill.SkillVersionNotFound | Failure>;
    /** The locked versions of the skills `refs` name, in their order; refs to nothing are left out. */
    readonly served: (
      organizationId: Session.OrganizationId,
      refs: ReadonlyArray<SkillRef>,
    ) => Effect.Effect<ReadonlyArray<ServedSkill>, Failure>;
    /** A skill version's manifest, cached: manifests are immutable. */
    readonly manifest: (hash: BlobStore.BlobHash) => Effect.Effect<SkillTree.Manifest, Failure>;
    /** A stored file's bytes. */
    readonly blob: (hash: BlobStore.BlobHash) => Effect.Effect<Option.Option<Uint8Array>, Failure>;
  }
>()("@agx-hub/server/SkillSources") {}
