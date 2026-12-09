import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import type * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as BlobStore from "./BlobStore.ts";
import type * as SkillTree from "./SkillTree.ts";
import type * as Database from "./Database.ts";

type Failure = Database.Failure;

export const SourceRow = Schema.Struct({
  id: Skill.SkillSourceId,
  name: Schema.String,
  kind: Skill.SourceKind,
  owner_user_id: Schema.NullOr(Session.UserId),
  repository_url: Schema.NullOr(Schema.String),
  subpath: Schema.String,
  policy: Schema.NullOr(Skill.UpdatePolicy),
  ref: Schema.NullOr(Schema.String),
  credential_id: Schema.NullOr(Schema.String),
  locked_commit: Schema.NullOr(Skill.CommitSha),
  locked_ref: Schema.NullOr(Schema.String),
  latest_commit: Schema.NullOr(Skill.CommitSha),
  last_checked_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  last_check_error: Schema.NullOr(Schema.String),
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});
export type SourceRow = typeof SourceRow.Type;

/** Every column a `SourceRow` needs, with the ref of the locked import. */
export const selectSources = `
  SELECT s.id, s.name, s.kind, s.owner_user_id, s.repository_url, s.subpath, s.policy, s.ref,
         (SELECT c.id FROM upstream_credentials c WHERE c.id = s.credential_id) AS credential_id, s.locked_commit,
         i.resolved_ref AS locked_ref, s.latest_commit, s.last_checked_at, s.last_check_error, s.created_at,
         s.updated_at
  FROM skill_sources s
  LEFT JOIN skill_imports i ON i.organization_id = s.organization_id AND i.source_id = s.id AND i.commit_sha = s.locked_commit
`;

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

export const selectVersions = `
  SELECT v.source_id, v.commit_sha, v.skill_name, v.path, v.manifest_hash, v.description, v.frontmatter,
         v.file_count, v.total_size::text AS total_size, v.origin_source_id, v.origin_skill_name, v.origin_commit
  FROM skill_versions v
`;

export const originOf = (row: VersionRow): Skill.SkillOrigin | null =>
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
    readonly manifest: (hash: BlobStore.BlobHash) => Effect.Effect<SkillTree.Manifest>;
    /** A stored file's bytes. */
    readonly blob: (hash: BlobStore.BlobHash) => Effect.Effect<Option.Option<Uint8Array>>;
  }
>()("@agx-hub/server/SkillSources") {}
