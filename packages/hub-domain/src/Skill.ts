import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Yaml from "yaml";
import * as Resource from "./Resource.ts";
import * as Rule from "./Rule.ts";
import * as Session from "./Session.ts";

export const SkillSourceId = Resource.Slug.pipe(Schema.brand("SkillSourceId"));
export type SkillSourceId = typeof SkillSourceId.Type;

export const SkillName = Resource.SkillName;
export type SkillName = Resource.SkillName;

/** A full Git object name: SHA-1 (40 hex digits) or SHA-256 (64). */
export const CommitSha = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, { message: "Use a full commit hash" }),
);
export type CommitSha = typeof CommitSha.Type;

/**
 * Where a source is cloned from: an `https://` URL. `http://` and `file://` pass too, for a server that allows them
 * (`AGX_HUB_GIT_PROTOCOLS`, for local test servers); `ssh://` and `user@host:path` never do, since they would fetch with
 * the host's SSH keys. Nothing else, so no transport helper (`ext::`) or option-looking argument reaches `git`.
 */
export const RepositoryUrl = Schema.Trimmed.check(
  Schema.isPattern(/^(?:https?|file):\/\/[^\s]+$/, { message: "Use an https:// URL" }),
  Schema.isMaxLength(2000),
);

/**
 * A directory inside the repository, `/`-separated; `""` is the root. No segment starts with `.`, so there is no `.`,
 * `..` or hidden directory.
 */
export const Subpath = Schema.String.check(
  Schema.isPattern(/^(?:[\w@+-][\w.@+-]*(?:\/[\w@+-][\w.@+-]*)*)?$/, {
    message: "Use a relative directory such as skills/engineering, or leave it empty for the root",
  }),
  Schema.isMaxLength(500),
);

/**
 * How a source follows its repository: `pinned` stays on one commit (`ref` is a commit, or a tag or branch resolved
 * once); `branch` follows the branch `ref` names; `semver` follows the highest tag matching the range in `ref`
 * (`^1.2`, `~2.0.1`, `>=1 <3`; tags may have a `v` prefix).
 */
export const UpdatePolicy = Schema.Literals(["pinned", "branch", "semver"]);
export type UpdatePolicy = typeof UpdatePolicy.Type;

/**
 * Where a source's skills come from: `git` imports them from a repository and follows its policy; `local` keeps them in
 * agx hub, where they are edited, every save a new version.
 */
export const SourceKind = Schema.Literals(["git", "local"]);
export type SourceKind = typeof SourceKind.Type;

export const Ref = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/** What a source imports: the repository, the directory in it, and the update policy with its ref. */
export const SourceSpec = Schema.Struct({
  repositoryUrl: RepositoryUrl,
  subpath: Subpath,
  policy: UpdatePolicy,
  ref: Ref,
  /**
   * The credential (`bearer` or `headers`) to fetch a private repository with, over HTTPS only; `null` for a public
   * repository. A shared one (the organization's or a team's), or a personal Git credential of the source's owner,
   * which only a personal source takes. A bearer token goes as HTTP Basic `x-access-token:<token>`.
   */
  credentialId: Schema.NullOr(Schema.String),
});
export interface SourceSpec extends Schema.Schema.Type<typeof SourceSpec> {}

export const CreateSkillSource = Schema.Struct({
  id: SkillSourceId,
  name: Resource.DisplayName,
  ...SourceSpec.fields,
  /** Also create a skill resource for every imported skill, with the ID `Resource.skillResourceId` gives it. */
  createResources: Schema.Boolean,
  /**
   * A source for the creator only (see `SkillSource.ownerId`); members only create these. A personal credential makes
   * the source personal whatever this says.
   */
  personal: Schema.optionalKey(Schema.Boolean),
});
export interface CreateSkillSource extends Schema.Schema.Type<typeof CreateSkillSource> {}

/**
 * Changes to a source; what is left out stays. A local source takes only `name`. A Git source's repository stays: a
 * new ref, path or policy is imported at once and the lock moves to it, as a check would; a new credential alone is
 * tried against the repository and keeps the lock.
 */
export const UpdateSkillSource = Schema.Struct({
  name: Schema.optionalKey(Resource.DisplayName),
  subpath: Schema.optionalKey(Subpath),
  policy: Schema.optionalKey(UpdatePolicy),
  ref: Schema.optionalKey(Ref),
  credentialId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export interface UpdateSkillSource extends Schema.Schema.Type<typeof UpdateSkillSource> {}

/** Something wrong with one file or skill of an import; the skill it names is left out. */
export const ImportProblem = Schema.Struct({
  path: Schema.String,
  message: Schema.String,
});
export interface ImportProblem extends Schema.Schema.Type<typeof ImportProblem> {}

/** A skill as an import found it, before or after storing. */
export const SkillSummary = Schema.Struct({
  name: SkillName,
  description: Schema.String,
  /** The skill's directory in the repository. */
  path: Schema.String,
  files: Schema.Finite,
  bytes: Schema.Finite,
});
export interface SkillSummary extends Schema.Schema.Type<typeof SkillSummary> {}

/** What importing a source would store, without storing it. */
export const SkillSourcePreview = Schema.Struct({
  commit: CommitSha,
  /** The branch or tag the commit was resolved from, or the commit itself. */
  resolvedRef: Schema.String,
  skills: Schema.Array(SkillSummary),
  problems: Schema.Array(ImportProblem),
});
export interface SkillSourcePreview extends Schema.Schema.Type<typeof SkillSourcePreview> {}

/** The skill version a fork was copied from: a skill of a source at one of its commits. */
export const SkillOrigin = Schema.Struct({
  sourceId: SkillSourceId,
  skillName: SkillName,
  commit: CommitSha,
});
export interface SkillOrigin extends Schema.Schema.Type<typeof SkillOrigin> {}

/** One imported, immutable tree of a skill's files, addressed by the hash of its manifest. */
export const SkillVersion = Schema.Struct({
  ...SkillSummary.fields,
  commit: CommitSha,
  manifestHash: Schema.String,
  /** What a forked skill was copied from, or last took upstream changes from; `null` for skills that are no fork. */
  origin: Schema.NullOr(SkillOrigin),
});
export interface SkillVersion extends Schema.Schema.Type<typeof SkillVersion> {}

/** Who saved a version of a local source. */
export const VersionAuthor = Schema.Struct({ id: Schema.String, name: Schema.String });
export interface VersionAuthor extends Schema.Schema.Type<typeof VersionAuthor> {}

/**
 * Every skill version one commit of a source produced. A local source's commits are its saves: agx hub names them by a
 * SHA-256, and each records its author and message.
 */
export const SkillImport = Schema.Struct({
  commit: CommitSha,
  /** The branch or tag a Git commit was resolved from; `local` for a local source's saves. */
  resolvedRef: Schema.String,
  importedAt: Schema.DateTimeUtcFromString,
  /** Who saved it; `null` for Git imports. */
  author: Schema.NullOr(VersionAuthor),
  /** The save's message; `null` for Git imports. */
  message: Schema.NullOr(Schema.String),
  skills: Schema.Array(SkillVersion),
  problems: Schema.Array(ImportProblem),
});
export interface SkillImport extends Schema.Schema.Type<typeof SkillImport> {}

/**
 * A skill source. `ownerId` is set on a personal source: one member added it for themselves (a local source of their
 * own, or a repository fetched with their personal credential); only they and owners and admins see it and change it,
 * and its skill resources are created personal, so only they get them until an owner or admin shares one.
 */
export const SkillSource = Schema.Struct({
  id: SkillSourceId,
  name: Schema.String,
  kind: SourceKind,
  ownerId: Schema.NullOr(Session.UserId),
  /** The repository a `git` source imports from; `null` for a local source. */
  git: Schema.NullOr(SourceSpec),
  /** The commit whose skill versions are served: the lock. A local source's lock is its latest save. */
  lockedCommit: Schema.NullOr(CommitSha),
  /** The branch or tag the locked commit was resolved from. */
  lockedRef: Schema.NullOr(Schema.String),
  /**
   * What the ref resolved to at the last check; differs from the lock after a rollback, or when a pinned source's tag
   * or branch moved on (a pinned source keeps its lock; "Check now" only records where its ref points).
   */
  latestCommit: Schema.NullOr(CommitSha),
  lastCheckedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** Why the last check failed; `null` when it succeeded. */
  lastCheckError: Schema.NullOr(Schema.String),
  /** The skill versions of the locked commit. */
  skills: Schema.Array(SkillVersion),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export interface SkillSource extends Schema.Schema.Type<typeof SkillSource> {}

/** A source with its history: every import, newest first. */
export const SkillSourceDetail = Schema.Struct({
  source: SkillSource,
  imports: Schema.Array(SkillImport),
});
export interface SkillSourceDetail extends Schema.Schema.Type<typeof SkillSourceDetail> {}

export const Rollback = Schema.Struct({ commit: CommitSha });
export interface Rollback extends Schema.Schema.Type<typeof Rollback> {}

/** One file of a skill version's manifest; `path` is relative to the skill's directory. */
export const ManifestFile = Schema.Struct({
  path: Schema.String,
  /** The lowercase hex SHA-256 of the file's bytes, its address in the blob store. */
  hash: Schema.String,
  size: Schema.Finite,
  executable: Schema.Boolean,
});
export interface ManifestFile extends Schema.Schema.Type<typeof ManifestFile> {}

/** A skill version with its `SKILL.md` and file list. */
export const SkillDetail = Schema.Struct({
  sourceId: SkillSourceId,
  version: SkillVersion,
  /** The `SKILL.md` frontmatter as parsed, verbatim. */
  frontmatter: Schema.Record(Schema.String, Schema.Json),
  skillMd: Schema.String,
  files: Schema.Array(ManifestFile),
});
export interface SkillDetail extends Schema.Schema.Type<typeof SkillDetail> {}

/** Which skill version to read: the locked one, or the one of `commit`. */
export const SkillQuery = Schema.Struct({ commit: Schema.optionalKey(CommitSha) });

export const SkillFile = Schema.Struct({
  ...ManifestFile.fields,
  /** The content when it is UTF-8 text; `null` for binary files. */
  text: Schema.NullOr(Schema.String),
});
export interface SkillFile extends Schema.Schema.Type<typeof SkillFile> {}

export class SkillSourceNotFound extends Schema.TaggedError<SkillSourceNotFound>()(
  "SkillSourceNotFound",
  { sourceId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class SkillSourceIdTaken extends Schema.TaggedError<SkillSourceIdTaken>()(
  "SkillSourceIdTaken",
  { sourceId: Schema.String },
  { httpApiStatus: 409 },
) {}

/** Skill resources still name the source; delete or change them first. */
export class SkillSourceInUse extends Schema.TaggedError<SkillSourceInUse>()(
  "SkillSourceInUse",
  { sourceId: Schema.String, resourceIds: Schema.Array(Schema.String) },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `Skill resources use this source: ${this.resourceIds.join(", ")}`;
  }
}

/** No import of the source has the commit, or no skill version has the name. */
export class SkillVersionNotFound extends Schema.TaggedError<SkillVersionNotFound>()(
  "SkillVersionNotFound",
  { sourceId: Schema.String, commit: Schema.NullOr(Schema.String), skillName: Schema.NullOr(Schema.String) },
  { httpApiStatus: 404 },
) {}

export class SkillFileNotFound extends Schema.TaggedError<SkillFileNotFound>()(
  "SkillFileNotFound",
  { path: Schema.String },
  { httpApiStatus: 404 },
) {}

/** The repository could not be read: unreachable, unknown ref, no matching tag, or no skills in it. */
export class SkillImportFailed extends Schema.TaggedError<SkillImportFailed>()(
  "SkillImportFailed",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

export class SkillSourceNotGit extends Schema.TaggedError<SkillSourceNotGit>()(
  "SkillSourceNotGit",
  { sourceId: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.sourceId} is a local source: it has no repository to check, and its skills roll back one by one`;
  }
}

/** Skills of Git sources change only through their repository; fork one into a local source to edit it. */
export class SkillSourceNotLocal extends Schema.TaggedError<SkillSourceNotLocal>()(
  "SkillSourceNotLocal",
  { sourceId: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.sourceId} is a Git source: its skills change through its repository; fork a skill to edit it`;
  }
}

/** The source already has a skill of this name. */
export class SkillExists extends Schema.TaggedError<SkillExists>()(
  "SkillExists",
  { sourceId: Schema.String, skillName: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.sourceId} already has a skill named ${this.skillName}`;
  }
}

/** Someone saved the skill since the version an edit started from. */
export class SkillEditConflict extends Schema.TaggedError<SkillEditConflict>()(
  "SkillEditConflict",
  { skillName: Schema.String, latestCommit: Schema.NullOr(Schema.String) },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.skillName} was saved by someone else since you started editing; reload it and apply your changes again`;
  }
}

/** What a save would store is not a skill serving accepts: bad `SKILL.md` frontmatter, bad paths or too much. */
export class SkillInvalid extends Schema.TaggedError<SkillInvalid>()(
  "SkillInvalid",
  { skillName: Schema.String, problems: Schema.Array(Schema.String) },
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return this.problems.join("; ");
  }
}

// Editing

/**
 * A file's path inside a skill, `/`-separated. No segment is empty or starts with `.`: imports skip hidden files, so
 * a saved skill holds none either.
 */
export const FilePath = Schema.String.check(
  Schema.isPattern(/^[\w@+-][\w.@+ -]*(?:\/[\w@+-][\w.@+ -]*)*$/, {
    message: "Use a relative path such as references/guide.md; no segment may start with a dot",
  }),
  Schema.isMaxLength(500),
);

/** A save's message. */
export const VersionMessage = Schema.Trimmed.check(
  Schema.isMinLength(1, { message: "Describe the change" }),
  Schema.isMaxLength(500),
);

/** What a saved file holds: new text, a file kept from the edited (or upstream) version by its hash, or an upload. */
export const FileContent = Schema.TaggedUnion({
  Text: { text: Schema.String },
  /** A file of the version the edit started from, or of the fork's upstream versions, by its SHA-256. */
  Stored: { hash: Schema.String },
  /** Bytes, base64-encoded: binary files. */
  Upload: { base64: Schema.String },
});
export type FileContent = typeof FileContent.Type;

export const DraftFile = Schema.Struct({
  path: FilePath,
  executable: Schema.Boolean,
  content: FileContent,
});
export interface DraftFile extends Schema.Schema.Type<typeof DraftFile> {}

/** A new version of a local skill: every file it holds, and the version the edit started from. */
export const SaveSkill = Schema.Struct({
  /** The commit whose version of the skill the edit started from; the save fails when the skill changed since. */
  baseCommit: CommitSha,
  message: VersionMessage,
  files: Schema.Array(DraftFile),
  /**
   * For a fork: the upstream commit whose changes this version takes in, which becomes its fork point. Left out, the
   * fork point stays.
   */
  originCommit: Schema.optional(CommitSha),
});
export interface SaveSkill extends Schema.Schema.Type<typeof SaveSkill> {}

export const CreateLocalSource = Schema.Struct({
  id: SkillSourceId,
  name: Resource.DisplayName,
  /** A source for the creator only (see `SkillSource.ownerId`); members only create these. */
  personal: Schema.optionalKey(Schema.Boolean),
});
export interface CreateLocalSource extends Schema.Schema.Type<typeof CreateLocalSource> {}

export const SkillDescription = Schema.Trimmed.check(
  Schema.isMinLength(1, { message: "Say what the skill is for and when to use it" }),
  Schema.isMaxLength(1024),
);

/** The local source a new or forked skill goes into: an existing one, or a new one made with it. */
export const LocalTarget = Schema.TaggedUnion({
  Existing: { sourceId: SkillSourceId },
  New: { id: SkillSourceId, name: Resource.DisplayName },
});
export type LocalTarget = typeof LocalTarget.Type;

/**
 * A new skill written in the editor, saved as its first version together with a new source when it goes into one (the
 * writer's own). Its skill resource, personal for a personal source, is turned on for the writer under `turnOnWhen`:
 * everywhere when left out.
 */
export const CreateLocalSkill = Schema.Struct({
  target: LocalTarget,
  name: SkillName,
  message: VersionMessage,
  /** Every file it holds; with no earlier version, none is `Stored`. */
  files: Schema.Array(DraftFile),
  turnOnWhen: Schema.optionalKey(Rule.Conditions),
});
export interface CreateLocalSkill extends Schema.Schema.Type<typeof CreateLocalSkill> {}

export const ForkSkill = Schema.Struct({
  /** The version to copy; the locked one when left out. */
  commit: Schema.optionalKey(CommitSha),
  target: LocalTarget,
  /** The fork's name; its `SKILL.md` `name` is rewritten to match when it differs. */
  name: SkillName,
  /** Also create a skill resource for the fork, with the ID `Resource.skillResourceId` gives it. */
  createResource: Schema.Boolean,
});
export interface ForkSkill extends Schema.Schema.Type<typeof ForkSkill> {}

export const CreatedSkill = Schema.Struct({
  sourceId: SkillSourceId,
  skillName: SkillName,
  commit: CommitSha,
  /** The skill resource created for it. */
  resourceId: Resource.ResourceId,
});
export interface CreatedSkill extends Schema.Schema.Type<typeof CreatedSkill> {}

export const Forked = Schema.Struct({
  sourceId: SkillSourceId,
  skillName: SkillName,
  commit: CommitSha,
  /** The skill resource created for the fork, if one was. */
  resourceId: Schema.NullOr(Schema.String),
});
export interface Forked extends Schema.Schema.Type<typeof Forked> {}

export const RestoreSkill = Schema.Struct({ commit: CommitSha, message: Schema.optionalKey(VersionMessage) });
export interface RestoreSkill extends Schema.Schema.Type<typeof RestoreSkill> {}

/** A `SKILL.md` to check as a save would, for the skill in directory `name`. */
export const ValidateSkill = Schema.Struct({ name: SkillName, skillMd: Schema.String });
export interface ValidateSkill extends Schema.Schema.Type<typeof ValidateSkill> {}

export const SkillValidation = Schema.Struct({ problems: Schema.Array(Schema.String) });
export interface SkillValidation extends Schema.Schema.Type<typeof SkillValidation> {}

/** A version of one skill: a commit where it changed (its files or its fork point). */
export const SkillHistoryEntry = Schema.Struct({
  commit: CommitSha,
  at: Schema.DateTimeUtcFromString,
  resolvedRef: Schema.String,
  author: Schema.NullOr(VersionAuthor),
  message: Schema.NullOr(Schema.String),
  manifestHash: Schema.String,
  origin: Schema.NullOr(SkillOrigin),
  /** Whether this is the version served. */
  locked: Schema.Boolean,
});
export interface SkillHistoryEntry extends Schema.Schema.Type<typeof SkillHistoryEntry> {}

export const SkillHistory = Schema.Struct({
  sourceId: SkillSourceId,
  kind: SourceKind,
  skillName: SkillName,
  /** Newest first. */
  entries: Schema.Array(SkillHistoryEntry),
});
export interface SkillHistory extends Schema.Schema.Type<typeof SkillHistory> {}

/** Every file of a skill version, with the text of the text files. */
export const SkillContents = Schema.Struct({
  version: SkillVersion,
  /** The `SKILL.md` frontmatter as parsed, verbatim. */
  frontmatter: Schema.Record(Schema.String, Schema.Json),
  files: Schema.Array(SkillFile),
});
export interface SkillContents extends Schema.Schema.Type<typeof SkillContents> {}

/** A version of the skill a fork was copied from. */
export const UpstreamVersion = Schema.Struct({ commit: CommitSha, manifestHash: Schema.String });

/**
 * How a fork stands against its origin: the fork point (the origin's version it was copied from or last took changes
 * from) and the version the origin's source serves now. `changed` when their files differ.
 */
export const UpstreamStatus = Schema.Struct({
  origin: SkillOrigin,
  forkPoint: Schema.NullOr(UpstreamVersion),
  current: Schema.NullOr(UpstreamVersion),
  changed: Schema.Boolean,
  /** Why the comparison is incomplete: the origin source was deleted, or no longer has the skill. */
  problem: Schema.NullOr(Schema.String),
});
export interface UpstreamStatus extends Schema.Schema.Type<typeof UpstreamStatus> {}

/** The frontmatter block: an opening `---` line, the YAML, a closing `---` line. */
const frontmatterBlock = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;

/** The YAML of a frontmatter block as a document, when it parses to a mapping (or is empty). */
const frontmatterDocument = (yaml: string): Option.Option<Yaml.Document> => {
  const document = Yaml.parseDocument(yaml);
  if (document.errors.length > 0) {
    return Option.none();
  }
  if (document.contents === null) {
    // Empty (or only comments): a fresh mapping, keeping the comments.
    const empty = new Yaml.Document({});
    empty.commentBefore = document.commentBefore;
    return Option.some(empty);
  }
  return Yaml.isMap(document.contents) ? Option.some(document) : Option.none();
};

/** A frontmatter value written as one plain scalar. */
const decodeScalar = Schema.decodeUnknownOption(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]));

/** The frontmatter keys agx hub reads and writes: those a skill is listed by. */
export type SkillMdField = "name" | "description";

/**
 * `skillMd` with the `field` of its frontmatter set to `value`: a skill's name is its directory's, so a fork under
 * another name, or upstream changes taken into one, need it rewritten, and the editor of a new skill writes both. The
 * frontmatter is parsed and written back as a YAML document, so comments, key order and quoting stay as they were; a
 * missing `name` goes first and a missing `description` after the name, and a `SKILL.md` without frontmatter gets a
 * block. `None` when the frontmatter is not YAML, or not a mapping.
 *
 * `yaml` is used only here: it parses without throwing (problems are in `document.errors`); writing back can only
 * throw on documents it did not parse, hence `liftThrowable` rather than a wrapper module.
 */
export const withSkillMdField = (skillMd: string, field: SkillMdField, value: string): Option.Option<string> => {
  const block = frontmatterBlock.exec(skillMd);
  const [whole, yaml] = block === null || block.index !== 0 ? ["", ""] : [block[0], block[1] ?? ""];
  const newline = whole.includes("\r\n") ? "\r\n" : "\n";
  return Option.flatMap(frontmatterDocument(yaml), (document) => {
    const contents = document.contents;
    if (Yaml.isMap(contents) && !contents.has(field)) {
      const at =
        field === "name"
          ? 0
          : contents.items.findIndex((pair) => Yaml.isScalar(pair.key) && pair.key.value === "name") + 1;
      contents.items.splice(at, 0, document.createPair(field, value));
    } else {
      document.set(field, value);
    }
    return Option.map(
      Option.liftThrowable(() => document.toString({ lineWidth: 0 }))(),
      (written) => `---${newline}${written.replaceAll(/\r?\n/g, newline)}---${newline}${skillMd.slice(whole.length)}`,
    );
  });
};

/** `skillMd` with its frontmatter `name` set to `name` (see `withSkillMdField`). */
export const renameSkillMd = (skillMd: string, name: string): Option.Option<string> =>
  withSkillMdField(skillMd, "name", name);

/**
 * The `name` and `description` of a `SKILL.md`'s frontmatter, `""` when missing or empty; `None` when the frontmatter
 * is not YAML, or not a mapping.
 */
export const skillMdFields = (skillMd: string): Option.Option<Record<SkillMdField, string>> => {
  const block = frontmatterBlock.exec(skillMd);
  const yaml = block === null || block.index !== 0 ? "" : (block[1] ?? "");
  return Option.map(frontmatterDocument(yaml), (document) => {
    const read = (field: SkillMdField) =>
      Option.match(decodeScalar(document.get(field)), { onNone: () => "", onSome: (value) => `${value}` });
    return { name: read("name"), description: read("description") };
  });
};
