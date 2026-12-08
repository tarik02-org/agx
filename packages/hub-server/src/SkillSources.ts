import { Session, Skill } from "@agx-hub/domain";
import { McpSkills } from "@agx-hub/mcp";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as BlobStore from "./BlobStore.ts";
import * as Live from "./Live.ts";
import type * as Encryption from "./Encryption.ts";
import * as Git from "./Git.ts";
import * as GitCredentials from "./GitCredentials.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SkillTree from "./SkillTree.ts";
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

/** What a Git source imports; `None` for a local source. */
export const gitSpec = (row: SourceRow): Option.Option<Skill.SourceSpec> =>
  row.kind === "git" && row.repository_url !== null && row.policy !== null && row.ref !== null
    ? Option.some({
        repositoryUrl: row.repository_url,
        subpath: row.subpath,
        policy: row.policy,
        ref: row.ref,
        credentialId: row.credential_id,
      })
    : Option.none();

const sameSpec = (a: Skill.SourceSpec, b: Skill.SourceSpec): boolean =>
  a.repositoryUrl === b.repositoryUrl &&
  a.subpath === b.subpath &&
  a.policy === b.policy &&
  a.ref === b.ref &&
  a.credentialId === b.credentialId;

/** Every column a `SourceRow` needs, with the ref of the locked import. */
export const selectSources = `
  SELECT s.id, s.name, s.kind, s.owner_user_id, s.repository_url, s.subpath, s.policy, s.ref,
         (SELECT c.id FROM ${Live.credentials} c WHERE c.id = s.credential_id) AS credential_id, s.locked_commit,
         i.resolved_ref AS locked_ref, s.latest_commit, s.last_checked_at, s.last_check_error, s.created_at,
         s.updated_at
  FROM ${Live.skillSources} s
  LEFT JOIN ${Live.skillImports} i ON i.source_key = s.key AND i.commit_sha = s.locked_commit
`;

export const VersionRow = Schema.Struct({
  source_id: Skill.SkillSourceId,
  commit_sha: Skill.CommitSha,
  skill_name: Skill.SkillName,
  path: Schema.String,
  manifest_hash: Schema.String,
  description: Schema.String,
  frontmatter: Schema.Record(Schema.String, Schema.Json),
  file_count: Schema.Finite,
  total_size: Schema.FiniteFromString,
  origin_source_id: Schema.NullOr(Skill.SkillSourceId),
  origin_skill_name: Schema.NullOr(Skill.SkillName),
  origin_commit: Schema.NullOr(Skill.CommitSha),
});
export type VersionRow = typeof VersionRow.Type;

export const selectVersions = `
  SELECT v.source_id, v.commit_sha, v.skill_name, v.path, v.manifest_hash, v.description, v.frontmatter,
         v.file_count, v.total_size::text AS total_size, v.origin_source_id, v.origin_skill_name, v.origin_commit
  FROM ${Live.skillVersions} v
`;

const ImportRow = Schema.Struct({
  commit_sha: Skill.CommitSha,
  resolved_ref: Schema.String,
  problems: Schema.Array(Skill.ImportProblem),
  imported_at: Schema.DateTimeUtcFromDate,
  author_id: Schema.NullOr(Schema.String),
  author_name: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
type ImportRow = typeof ImportRow.Type;

const authorOf = (row: ImportRow): Skill.VersionAuthor | null =>
  row.author_id === null ? null : { id: row.author_id, name: row.author_name ?? row.author_id };

export const originOf = (row: VersionRow): Skill.SkillOrigin | null =>
  row.origin_source_id === null || row.origin_skill_name === null || row.origin_commit === null
    ? null
    : { sourceId: row.origin_source_id, skillName: row.origin_skill_name, commit: row.origin_commit };

const ProblemsJson = Schema.fromJsonString(Schema.Array(Skill.ImportProblem));

export const toVersion = (row: VersionRow): Skill.SkillVersion => ({
  name: row.skill_name,
  description: row.description,
  path: row.path,
  files: row.file_count,
  bytes: row.total_size,
  commit: row.commit_sha,
  manifestHash: row.manifest_hash,
  origin: originOf(row),
});

const toSource = (row: SourceRow, versions: ReadonlyArray<VersionRow>): Skill.SkillSource => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  ownerId: row.owner_user_id,
  git: Option.getOrNull(gitSpec(row)),
  lockedCommit: row.locked_commit,
  lockedRef: row.locked_ref,
  latestCommit: row.latest_commit,
  lastCheckedAt: row.last_checked_at,
  lastCheckError: row.last_check_error,
  skills: versions.flatMap((version) =>
    version.source_id === row.id && version.commit_sha === row.locked_commit ? [toVersion(version)] : [],
  ),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const sameOrigin = (a: VersionRow, b: VersionRow) =>
  a.origin_source_id === b.origin_source_id &&
  a.origin_skill_name === b.origin_skill_name &&
  a.origin_commit === b.origin_commit;

/**
 * One skill's versions from a source's imports (oldest first) and the skill's version row at each commit: a run of
 * commits with the same files and fork point is one version, named by the run's first commit. Newest first.
 */
const historyOf = (
  imports: ReadonlyArray<ImportRow>,
  byCommit: ReadonlyMap<string, VersionRow>,
  locked: string | null,
): Array<Skill.SkillHistoryEntry> => {
  const runs: Array<{ readonly first: ImportRow; readonly row: VersionRow; readonly commits: Array<string> }> = [];
  let previous: VersionRow | undefined;
  for (const entry of imports) {
    const row = byCommit.get(entry.commit_sha);
    const run = runs.at(-1);
    if (row === undefined) {
      previous = undefined;
    } else if (
      run !== undefined &&
      previous !== undefined &&
      previous.manifest_hash === row.manifest_hash &&
      sameOrigin(previous, row)
    ) {
      run.commits.push(entry.commit_sha);
    } else {
      previous = row;
      runs.push({ first: entry, row, commits: [entry.commit_sha] });
    }
  }
  return runs.toReversed().map(({ first, row, commits }) => ({
    commit: first.commit_sha,
    at: first.imported_at,
    resolvedRef: first.resolved_ref,
    author: authorOf(first),
    message: first.message,
    manifestHash: row.manifest_hash,
    origin: originOf(row),
    locked: locked !== null && commits.includes(locked),
  }));
};

/** A skill read from a checkout: its files' bytes and its parsed frontmatter. */
interface ScannedSkill {
  readonly found: SkillTree.FoundSkill;
  readonly description: string;
  readonly frontmatter: McpSkills.Frontmatter;
  readonly files: ReadonlyArray<{ readonly file: SkillTree.FoundFile; readonly bytes: Uint8Array }>;
  readonly bytes: number;
}

interface Scan {
  readonly target: SkillTree.Target;
  readonly skills: ReadonlyArray<ScannedSkill>;
  readonly problems: ReadonlyArray<Skill.ImportProblem>;
}

const summaryOf = (skill: ScannedSkill): Skill.SkillSummary => ({
  name: skill.found.name,
  description: skill.description,
  path: skill.found.directory,
  files: skill.files.length,
  bytes: skill.bytes,
});

/** A skill version a connection is served: the locked version of a source's skill. */
export interface ServedSkill {
  readonly sourceId: Skill.SkillSourceId;
  readonly name: Skill.SkillName;
  readonly description: string;
  readonly frontmatter: McpSkills.Frontmatter;
  readonly manifestHash: BlobStore.BlobHash;
}

/** A skill a skill resource names. */
export interface SkillRef {
  readonly sourceId: string;
  readonly skillName: string;
}

const decodeText = (bytes: Uint8Array) => Option.getOrNull(McpSkills.decodeText(bytes));

const importFailed = (message: string) => new Skill.SkillImportFailed({ message });

/** Who is asking about sources: a user, and whether they are an owner or admin of the organization. */
export interface Viewer {
  readonly userId: Session.UserId;
  readonly manager: boolean;
}

/**
 * Who sees a source: the organization's are everyone's; a personal one is its owner's and the owners' and admins'
 * (as `Configuration.visibleTo` has it for personal resources).
 */
export const visibleTo = (ownerId: Session.UserId | null, viewer: Viewer): boolean =>
  ownerId === null || ownerId === viewer.userId || viewer.manager;

/** Who changes a source: owners and admins any; a member their own personal ones. */
export const changeableBy = (ownerId: Session.UserId | null, viewer: Viewer): boolean =>
  viewer.manager || (ownerId !== null && ownerId === viewer.userId);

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
      skillName: Skill.SkillName,
      commit: Option.Option<Skill.CommitSha>,
    ) => Effect.Effect<Skill.SkillDetail, Skill.SkillSourceNotFound | Skill.SkillVersionNotFound | Failure>;
    /** Every file of a skill version, with the text of text files. */
    readonly contents: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skillName: Skill.SkillName,
      commit: Option.Option<Skill.CommitSha>,
    ) => Effect.Effect<Skill.SkillContents, Skill.SkillSourceNotFound | Skill.SkillVersionNotFound | Failure>;
    /** The versions of one skill: the commits where its files or fork point changed, newest first. */
    readonly history: (
      organizationId: Session.OrganizationId,
      sourceId: Skill.SkillSourceId,
      skillName: Skill.SkillName,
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

export const make = Effect.fn("SkillSources.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* Git.Git;
  const gitCredentials = yield* GitCredentials.GitCredentials;
  const blobs = yield* BlobStore.BlobStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* SkillStore.SkillStore;

  // Reading

  const findSources = SqlSchema.findAll({
    Request: Schema.String,
    Result: SourceRow,
    execute: (organizationId) => sql`
      ${sql.literal(selectSources)} WHERE s.organization_id = ${organizationId} ORDER BY s.id
    `,
  });

  const findSource = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String }),
    Result: SourceRow,
    execute: ({ organizationId, sourceId }) => sql`
      ${sql.literal(selectSources)} WHERE s.organization_id = ${organizationId} AND s.id = ${sourceId}
    `,
  });

  const findLockedVersions = SqlSchema.findAll({
    Request: Schema.String,
    Result: VersionRow,
    execute: (organizationId) => sql`
      ${sql.literal(selectVersions)}
      JOIN ${sql.literal(Live.skillSources)} s ON s.key = v.source_key AND s.locked_commit = v.commit_sha
      WHERE v.organization_id = ${organizationId}
      ORDER BY v.skill_name
    `,
  });

  const findVersions = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String }),
    Result: VersionRow,
    execute: ({ organizationId, sourceId }) => sql`
      ${sql.literal(selectVersions)}
      WHERE v.organization_id = ${organizationId} AND v.source_id = ${sourceId}
      ORDER BY v.skill_name
    `,
  });

  const findImports = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String }),
    Result: ImportRow,
    execute: ({ organizationId, sourceId }) => sql`
      SELECT commit_sha, resolved_ref, problems, imported_at, author_id, author_name, message
      FROM ${sql.literal(Live.skillImports)} i
      WHERE organization_id = ${organizationId} AND source_id = ${sourceId}
      ORDER BY seq DESC
    `,
  });

  const sourceRow = Effect.fn("SkillSources.sourceRow")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
  ) {
    const found = yield* findSource({ organizationId, sourceId });
    if (Option.isNone(found)) {
      return yield* new Skill.SkillSourceNotFound({ sourceId });
    }
    return found.value;
  });

  const list = Effect.fn("SkillSources.list")(function* (organizationId: Session.OrganizationId, viewer?: Viewer) {
    const [rows, versions] = yield* Effect.all([findSources(organizationId), findLockedVersions(organizationId)]);
    return rows
      .filter((row) => viewer === undefined || visibleTo(row.owner_user_id, viewer))
      .map((row) => toSource(row, versions));
  });

  const getSource = Effect.fn("SkillSources.getSource")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    const versions = yield* findVersions({ organizationId, sourceId });
    return toSource(row, versions);
  });

  const access = Effect.fn("SkillSources.access")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    viewer: Viewer,
    change: boolean,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    if (!visibleTo(row.owner_user_id, viewer)) {
      return yield* new Skill.SkillSourceNotFound({ sourceId });
    }
    if (change && !changeableBy(row.owner_user_id, viewer)) {
      return yield* new Session.Forbidden({
        message: "Only owners and admins change the organization's skill sources; members change their own",
      });
    }
    return toSource(row, []);
  });

  const get = Effect.fn("SkillSources.get")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    const [versions, imports] = yield* Effect.all([
      findVersions({ organizationId, sourceId }),
      findImports({ organizationId, sourceId }),
    ]);
    return {
      source: toSource(row, versions),
      imports: imports.map((entry): Skill.SkillImport => ({
        commit: entry.commit_sha,
        resolvedRef: entry.resolved_ref,
        importedAt: entry.imported_at,
        author: authorOf(entry),
        message: entry.message,
        problems: entry.problems,
        skills: versions.filter((version) => version.commit_sha === entry.commit_sha).map(toVersion),
      })),
    };
  });

  // Importing

  /** What to fetch `spec` with for the organization (see `GitCredentials`). */
  const authOf = (organizationId: Session.OrganizationId, spec: Skill.SourceSpec, owner: Session.UserId | null) =>
    gitCredentials.authFor(organizationId, spec.repositoryUrl, spec.credentialId, owner);

  const resolve = Effect.fn("SkillSources.resolve")(function* (spec: Skill.SourceSpec, auth: Git.Auth | undefined) {
    const patterns = SkillTree.remotePatterns(spec.policy, spec.ref);
    const refs = Option.isNone(patterns)
      ? []
      : yield* git
          .lsRemote(spec.repositoryUrl, patterns.value, auth)
          .pipe(Effect.mapError((error) => importFailed(error.message)));
    const target = SkillTree.resolveTarget(spec.policy, spec.ref, refs);
    return Result.isFailure(target) ? yield* importFailed(target.failure) : target.success;
  });

  /** Checks out `target` and reads every skill under the source's subpath. */
  const scan = Effect.fn("SkillSources.scan")(function* (
    spec: Skill.SourceSpec,
    target: SkillTree.Target,
    auth: Git.Auth | undefined,
  ) {
    const checkout = yield* git
      .checkout(spec.repositoryUrl, target.commit, auth)
      .pipe(Effect.mapError((error) => importFailed(error.message)));
    const discovery = SkillTree.discover(checkout.entries, spec.subpath, SkillTree.repositoryName(spec.repositoryUrl));
    const problems: Array<Skill.ImportProblem> = [...discovery.problems];
    const skills: Array<ScannedSkill> = [];
    for (const found of discovery.skills) {
      const files = yield* Effect.forEach(found.files, (file) =>
        fs.readFile(path.join(checkout.directory, ...file.treePath.split("/"))).pipe(
          Effect.map((bytes) => ({ file, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) })),
          Effect.mapError((error) => importFailed(`Cannot read ${file.treePath}: ${error.message}`)),
        ),
      );
      const bytes = files.reduce((total, entry) => total + entry.bytes.byteLength, 0);
      const skillMd = files.find((entry) => entry.file.path === "SKILL.md");
      if (skillMd === undefined) {
        continue;
      }
      const parsed = yield* McpSkills.parseFrontmatter(found.name, skillMd.bytes).pipe(Effect.result);
      if (Result.isFailure(parsed)) {
        problems.push({
          path: `${found.directory === "" ? "" : `${found.directory}/`}SKILL.md`,
          message: `${parsed.failure.message}; skill ${found.name} skipped`,
        });
        continue;
      }
      skills.push({
        found,
        description: McpSkills.descriptionOf(parsed.success),
        frontmatter: parsed.success,
        files,
        bytes,
      });
    }
    const scanned: Scan = { target, skills, problems };
    return scanned;
  }, Effect.scoped);

  const preview = Effect.fn("SkillSources.preview")(function* (
    organizationId: Session.OrganizationId,
    spec: Skill.SourceSpec,
    owner: Session.UserId | null = null,
  ) {
    const auth = yield* authOf(organizationId, spec, owner);
    const target = yield* resolve(spec, auth);
    const scanned = yield* scan(spec, target, auth);
    return {
      commit: target.commit,
      resolvedRef: target.resolvedRef,
      skills: scanned.skills.map(summaryOf),
      problems: scanned.problems,
    };
  });

  /** Puts every file and each skill's manifest in the blob store and records the import of the scanned commit. */
  const storeImport = Effect.fn("SkillSources.storeImport")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    scanned: Scan,
  ) {
    yield* sql`
      INSERT INTO skill_imports (organization_id, source_id, commit_sha, resolved_ref, problems)
      VALUES (${organizationId}, ${sourceId}, ${scanned.target.commit}, ${scanned.target.resolvedRef},
              ${yield* Schema.encodeEffect(ProblemsJson)(scanned.problems)}::jsonb)
      ON CONFLICT DO NOTHING
    `;
    for (const skill of scanned.skills) {
      const manifestHash = yield* store.putFiles(
        skill.files.map(({ file, bytes }) => ({ path: file.path, bytes, executable: file.executable })),
      );
      yield* store.insertVersion({
        organizationId,
        sourceId,
        commit: scanned.target.commit,
        name: skill.found.name,
        path: skill.found.directory,
        manifestHash,
        description: skill.description,
        frontmatter: skill.frontmatter,
        fileCount: skill.files.length,
        totalSize: skill.bytes,
        origin: null,
      });
    }
  });

  const hasImport = (organizationId: string, sourceId: string, commit: string) =>
    Effect.map(
      sql<{ found: number }>`
        SELECT 1 AS found FROM ${sql.literal(Live.skillImports)} i
        WHERE organization_id = ${organizationId} AND source_id = ${sourceId} AND commit_sha = ${commit}
      `,
      (rows) => rows.length > 0,
    );

  const lockTo = (organizationId: string, sourceId: string, commit: string) => sql`
    UPDATE skill_sources
    SET locked_commit = ${commit}, latest_commit = ${commit}, last_checked_at = now(), last_check_error = NULL
    WHERE organization_id = ${organizationId} AND id = ${sourceId} AND deleted_at IS NULL
  `;

  const mayUseCredential = Effect.fn("SkillSources.mayUseCredential")(function* (
    organizationId: Session.OrganizationId,
    viewer: Viewer,
    credentialId: string | null,
  ) {
    if (credentialId === null || viewer.manager) {
      return;
    }
    // What a shared credential reads is the organization's.
    const owner = yield* gitCredentials.ownerOf(organizationId, credentialId);
    if (Option.isSome(owner) && GitCredentials.CredentialOwner.guards.Shared(owner.value)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins fetch with shared credentials" });
    }
  });

  const create = Effect.fn("SkillSources.create")(function* (
    organizationId: Session.OrganizationId,
    request: Skill.CreateSkillSource,
    viewer: Viewer,
  ) {
    const { createResources, id, name, personal: asked, ...spec } = request;
    yield* mayUseCredential(organizationId, viewer, spec.credentialId);
    if (Option.isSome(yield* findSource({ organizationId, sourceId: id }))) {
      return yield* new Skill.SkillSourceIdTaken({ sourceId: id });
    }
    const credentialOwner =
      spec.credentialId === null ? Option.none() : yield* gitCredentials.ownerOf(organizationId, spec.credentialId);
    // A personal credential reads what its owner may read; the source is theirs, so nobody else gets that unasked.
    const personal =
      asked === true ||
      (Option.isSome(credentialOwner) && GitCredentials.CredentialOwner.guards.User(credentialOwner.value));
    if (!personal && !viewer.manager) {
      return yield* new Session.Forbidden({
        message: "Members add skill sources for themselves; owners and admins add the organization's",
      });
    }
    const ownerId = personal ? viewer.userId : null;
    // Fetched before the transaction opens, so no connection waits on the network; the insert below still catches a
    // concurrent create of the same ID.
    const auth = yield* authOf(organizationId, spec, ownerId);
    const target = yield* resolve(spec, auth);
    const scanned = yield* scan(spec, target, auth);
    if (scanned.skills.length === 0) {
      return yield* importFailed(
        `No skills at ${target.commit.slice(0, 12)}${spec.subpath === "" ? "" : ` under ${spec.subpath}`}`,
      );
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const inserted = yield* sql<{ id: string }>`
          INSERT INTO skill_sources (organization_id, id, name, owner_user_id, repository_url, subpath, policy, ref,
                                     credential_id)
          VALUES (${organizationId}, ${id}, ${name}, ${ownerId}, ${spec.repositoryUrl}, ${spec.subpath},
                  ${spec.policy}, ${spec.ref}, ${spec.credentialId})
          ON CONFLICT DO NOTHING
          RETURNING id
        `;
        if (inserted.length === 0) {
          return yield* new Skill.SkillSourceIdTaken({ sourceId: id });
        }
        yield* storeImport(organizationId, id, scanned);
        yield* lockTo(organizationId, id, target.commit);
        if (createResources) {
          for (const skill of scanned.skills) {
            yield* store.insertSkillResource(
              organizationId,
              id,
              { name: skill.found.name, description: skill.description },
              ownerId,
            );
          }
        }
      }),
    );
    return yield* getSource(organizationId, id).pipe(Effect.orDie);
  });

  const update = Effect.fn("SkillSources.update")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    request: Skill.UpdateSkillSource,
  ) {
    const { name } = request;
    const row = yield* sourceRow(organizationId, sourceId);
    const rename = sql`
      UPDATE skill_sources SET name = ${name ?? row.name}
      WHERE organization_id = ${organizationId} AND id = ${sourceId} AND deleted_at IS NULL
    `;
    const current = gitSpec(row);
    if (Option.isNone(current)) {
      if (
        request.subpath !== undefined ||
        request.policy !== undefined ||
        request.ref !== undefined ||
        request.credentialId !== undefined
      ) {
        return yield* new Skill.SkillSourceNotGit({ sourceId });
      }
      yield* rename;
      return yield* getSource(organizationId, sourceId);
    }
    const before = current.value;
    const spec: Skill.SourceSpec = {
      repositoryUrl: before.repositoryUrl,
      subpath: request.subpath ?? before.subpath,
      policy: request.policy ?? before.policy,
      ref: request.ref ?? before.ref,
      credentialId: request.credentialId === undefined ? before.credentialId : request.credentialId,
    };
    const reimport = spec.subpath !== before.subpath || spec.policy !== before.policy || spec.ref !== before.ref;
    if (!reimport && spec.credentialId === before.credentialId) {
      yield* rename;
      return yield* getSource(organizationId, sourceId);
    }

    // As in `create`, the network is done with before the transaction opens.
    const auth = yield* authOf(organizationId, spec, row.owner_user_id);
    const target = yield* resolve(spec, auth);
    const scanned = reimport ? yield* scan(spec, target, auth) : undefined;
    if (scanned !== undefined && scanned.skills.length === 0) {
      return yield* importFailed(
        `No skills at ${target.commit.slice(0, 12)}${spec.subpath === "" ? "" : ` under ${spec.subpath}`}; nothing changed`,
      );
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (!(yield* store.tryLock(organizationId, sourceId))) {
          return yield* importFailed("The source is being checked right now; try again in a moment");
        }
        yield* rename;
        yield* sql`
          UPDATE skill_sources
          SET subpath = ${spec.subpath}, policy = ${spec.policy}, ref = ${spec.ref}, credential_id = ${spec.credentialId}
          WHERE organization_id = ${organizationId} AND id = ${sourceId} AND deleted_at IS NULL
        `;
        if (scanned === undefined) {
          return;
        }
        if (spec.subpath !== before.subpath) {
          // Imports are kept per commit: one made under the old subpath holds other skills, so it is made again.
          const source = sql`(
            SELECT key FROM ${sql.literal(Live.skillSources)} s WHERE organization_id = ${organizationId} AND id = ${sourceId}
          )`;
          yield* sql`DELETE FROM skill_versions WHERE source_key = ${source} AND commit_sha = ${target.commit}`;
          yield* sql`DELETE FROM skill_imports WHERE source_key = ${source} AND commit_sha = ${target.commit}`;
        }
        if (!(yield* hasImport(organizationId, sourceId, target.commit))) {
          yield* storeImport(organizationId, sourceId, scanned);
        }
        yield* lockTo(organizationId, sourceId, target.commit);
      }),
    );
    if (scanned !== undefined) {
      yield* store.announce(organizationId, sourceId);
    }
    return yield* getSource(organizationId, sourceId);
  });

  const remove = Effect.fn("SkillSources.remove")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
  ) {
    yield* sourceRow(organizationId, sourceId);
    const users = yield* sql<{ id: string }>`
      SELECT id FROM ${sql.literal(Live.resources)} r
      WHERE organization_id = ${organizationId} AND kind = 'Skill' AND spec ->> 'sourceId' = ${sourceId}
      ORDER BY id
    `;
    if (users.length > 0) {
      return yield* new Skill.SkillSourceInUse({ sourceId, resourceIds: users.map((row) => row.id) });
    }
    yield* sql`
      UPDATE skill_sources SET deleted_at = now()
      WHERE organization_id = ${organizationId} AND id = ${sourceId} AND deleted_at IS NULL
    `;
  });

  const recordError = (organizationId: string, sourceId: string, message: string) => sql`
    UPDATE skill_sources SET last_checked_at = now(), last_check_error = ${message}
    WHERE organization_id = ${organizationId} AND id = ${sourceId} AND deleted_at IS NULL
  `;

  /**
   * Checks a tracking source and imports what moved. The network (resolving the ref, fetching and storing a new commit's
   * files) is done first, outside any transaction; then a short transaction under the source's advisory lock records
   * the result, unless the source changed meanwhile.
   */
  const check = Effect.fn("SkillSources.check")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    const found = gitSpec(row);
    if (Option.isNone(found)) {
      return yield* new Skill.SkillSourceNotGit({ sourceId });
    }
    const spec = found.value;
    const moved = yield* Effect.gen(function* () {
      const auth = yield* authOf(organizationId, spec, row.owner_user_id);
      const target = yield* resolve(spec, auth);
      // A pinned source stays where it was imported: the check only records where its ref points now (the same commit
      // for a pinned commit hash), so the source page shows when a pinned tag or branch moved.
      const recordOnly =
        (row.policy === "pinned" && row.locked_commit !== null) ||
        (target.commit === row.latest_commit && row.locked_commit !== null);
      const scanned =
        recordOnly || (yield* hasImport(organizationId, sourceId, target.commit))
          ? undefined
          : yield* scan(spec, target, auth);
      if (scanned !== undefined && scanned.skills.length === 0) {
        return yield* importFailed(`No skills at ${target.commit.slice(0, 12)}; kept the current version`);
      }
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          if (!(yield* store.tryLock(organizationId, sourceId))) {
            // Another replica or request is recording a check right now; its result is as fresh as ours.
            return false;
          }
          const current = yield* sourceRow(organizationId, sourceId);
          if (!Option.exists(gitSpec(current), (now) => sameSpec(now, spec))) {
            // Changed while the network was busy (`update`): what was fetched is for the old settings.
            return false;
          }
          if (recordOnly) {
            yield* sql`
              UPDATE skill_sources
              SET latest_commit = ${target.commit}, last_checked_at = now(), last_check_error = NULL
              WHERE organization_id = ${organizationId} AND id = ${sourceId} AND deleted_at IS NULL
            `;
            return false;
          }
          if (scanned !== undefined && !(yield* hasImport(organizationId, sourceId, target.commit))) {
            yield* storeImport(organizationId, sourceId, scanned);
          }
          yield* lockTo(organizationId, sourceId, target.commit);
          return current.locked_commit !== target.commit;
        }),
      );
    }).pipe(Effect.tapErrorTag("SkillImportFailed", (error) => recordError(organizationId, sourceId, error.message)));
    if (moved) {
      yield* Effect.logInfo("Skill source updated").pipe(Effect.annotateLogs({ organizationId, sourceId }));
      yield* store.announce(organizationId, sourceId);
    }
    return yield* getSource(organizationId, sourceId);
  });

  const checkAll = Effect.gen(function* () {
    const due = yield* sql<{ organization_id: Session.OrganizationId; id: Skill.SkillSourceId }>`
      SELECT organization_id, id FROM ${sql.literal(Live.skillSources)} s WHERE kind = 'git' AND policy <> 'pinned'
      ORDER BY last_checked_at NULLS FIRST, organization_id, id
    `;
    for (const { organization_id, id } of due) {
      yield* check(organization_id, id).pipe(
        Effect.catchTags({
          // Only Git sources are listed, and a source keeps its kind.
          SkillSourceNotGit: () => Effect.void,
          SkillImportFailed: (error) =>
            Effect.logWarning("Skill source check failed", error.message).pipe(
              Effect.annotateLogs({ organizationId: organization_id, sourceId: id }),
            ),
          // Deleted since it was listed.
          SkillSourceNotFound: () => Effect.void,
        }),
      );
    }
  }).pipe(Effect.withSpan("SkillSources.checkAll"));

  const rollback = Effect.fn("SkillSources.rollback")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    commit: Skill.CommitSha,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    if (row.kind === "local") {
      return yield* new Skill.SkillSourceNotGit({ sourceId });
    }
    if (!(yield* hasImport(organizationId, sourceId, commit))) {
      return yield* new Skill.SkillVersionNotFound({ sourceId, commit, skillName: null });
    }
    yield* sql`
      UPDATE skill_sources SET locked_commit = ${commit}
      WHERE organization_id = ${organizationId} AND id = ${sourceId} AND deleted_at IS NULL
    `;
    yield* store.announce(organizationId, sourceId);
    return yield* getSource(organizationId, sourceId);
  });

  // Reading versions

  const manifests = yield* Cache.make({
    capacity: 1024,
    lookup: (hash: BlobStore.BlobHash) =>
      Effect.gen(function* () {
        const bytes = yield* blobs.get(hash);
        if (Option.isNone(bytes)) {
          return yield* Effect.die(`Manifest ${hash} is missing from the blob store`);
        }
        return yield* Schema.decodeEffect(SkillTree.ManifestJson)(new TextDecoder().decode(bytes.value));
      }).pipe(Effect.orDie),
  });

  const manifest = (hash: BlobStore.BlobHash) => Cache.get(manifests, hash);

  const blob = (hash: BlobStore.BlobHash) => Effect.orDie(blobs.get(hash));

  const version = Effect.fn("SkillSources.version")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skillName: Skill.SkillName,
    commit: Option.Option<Skill.CommitSha>,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    const wanted = Option.getOrElse(commit, () => row.locked_commit);
    const versions = yield* findVersions({ organizationId, sourceId });
    const found = versions.find((entry) => entry.commit_sha === wanted && entry.skill_name === skillName);
    if (found === undefined) {
      return yield* new Skill.SkillVersionNotFound({ sourceId, commit: wanted, skillName });
    }
    return found;
  });

  const skill = Effect.fn("SkillSources.skill")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skillName: Skill.SkillName,
    commit: Option.Option<Skill.CommitSha>,
  ) {
    const row = yield* version(organizationId, sourceId, skillName, commit);
    const { files } = yield* manifest(asBlobHash(row.manifest_hash));
    const skillMd = files.find((file) => file.path === "SKILL.md");
    const bytes = skillMd === undefined ? Option.none() : yield* blob(asBlobHash(skillMd.hash));
    const detail: Skill.SkillDetail = {
      sourceId,
      version: toVersion(row),
      frontmatter: row.frontmatter,
      skillMd: Option.isNone(bytes) ? "" : (decodeText(bytes.value) ?? ""),
      files,
    };
    return detail;
  });

  const contents = Effect.fn("SkillSources.contents")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skillName: Skill.SkillName,
    commit: Option.Option<Skill.CommitSha>,
  ) {
    const row = yield* version(organizationId, sourceId, skillName, commit);
    const { files } = yield* manifest(asBlobHash(row.manifest_hash));
    const read = yield* Effect.forEach(files, (entry) =>
      Effect.flatMap(blob(asBlobHash(entry.hash)), (bytes) =>
        Option.isNone(bytes)
          ? Effect.die(`Blob ${entry.hash} of ${skillName}/${entry.path} is missing from the blob store`)
          : Effect.succeed<Skill.SkillFile>({ ...entry, text: decodeText(bytes.value) }),
      ),
    );
    const result: Skill.SkillContents = { version: toVersion(row), frontmatter: row.frontmatter, files: read };
    return result;
  });

  const history = Effect.fn("SkillSources.history")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skillName: Skill.SkillName,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    const [versions, imports] = yield* Effect.all([
      findVersions({ organizationId, sourceId }),
      findImports({ organizationId, sourceId }),
    ]);
    const entries = historyOf(
      imports.toReversed(),
      new Map(
        versions.flatMap((entry) => (entry.skill_name === skillName ? [[entry.commit_sha, entry] as const] : [])),
      ),
      row.locked_commit,
    );
    if (entries.length === 0) {
      return yield* new Skill.SkillVersionNotFound({ sourceId, commit: null, skillName });
    }
    const result: Skill.SkillHistory = { sourceId, kind: row.kind, skillName, entries };
    return result;
  });

  const served = Effect.fn("SkillSources.served")(function* (
    organizationId: Session.OrganizationId,
    refs: ReadonlyArray<SkillRef>,
  ) {
    if (refs.length === 0) {
      return [];
    }
    const versions = yield* findLockedVersions(organizationId);
    return refs.flatMap((ref): Array<ServedSkill> => {
      const found = versions.find((entry) => entry.source_id === ref.sourceId && entry.skill_name === ref.skillName);
      return found === undefined
        ? []
        : [
            {
              sourceId: found.source_id,
              name: found.skill_name,
              description: found.description,
              frontmatter: found.frontmatter,
              manifestHash: asBlobHash(found.manifest_hash),
            },
          ];
    });
  });

  return SkillSources.of({
    list,
    access,
    mayUseCredential,
    get,
    preview,
    create,
    update,
    remove,
    check,
    checkAll,
    rollback,
    skill,
    contents,
    history,
    served,
    manifest,
    blob,
  });
});

export const layer: Layer.Layer<
  SkillSources,
  never,
  | SqlClient.SqlClient
  | Encryption.Encryption
  | Git.Git
  | BlobStore.BlobStore
  | FileSystem.FileSystem
  | Path.Path
  | SkillStore.SkillStore
> = Layer.effect(SkillSources, make()).pipe(Layer.provide(GitCredentials.layer));
