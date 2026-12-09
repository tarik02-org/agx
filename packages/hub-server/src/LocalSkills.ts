import * as Skill from "@agx-hub/domain/Skill";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as EventBus from "./EventBus.ts";
import * as SkillSources from "./SkillSources.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SkillTree from "./SkillTree.ts";
import type * as Database from "./Database.ts";

type Failure = Database.Failure;

/** A file of a version about to be stored. */
interface FileBytes {
  readonly path: string;
  readonly executable: boolean;
  readonly bytes: Uint8Array;
}

/** A skill version as a commit of a local source records it. */
interface Entry {
  readonly name: Resource.SkillName;
  readonly manifestHash: string;
  readonly description: string;
  readonly frontmatter: McpSkills.Frontmatter;
  readonly fileCount: number;
  readonly totalSize: number;
  readonly origin: Skill.SkillOrigin | null;
}

const entryOf = (row: SkillSources.VersionRow): Entry => ({
  name: row.skill_name,
  manifestHash: row.manifest_hash,
  description: row.description,
  frontmatter: row.frontmatter,
  fileCount: row.file_count,
  totalSize: row.total_size,
  origin: SkillSources.originOf(row),
});

/** The entries of every skill of a commit but `name`. */
const without = (current: ReadonlyArray<SkillSources.VersionRow>, name: string) =>
  current.flatMap((row) => (row.skill_name === name ? [] : [entryOf(row)]));

/** A version of an upstream skill as a fork's status names it. */
const versionOf = (found: Option.Option<SkillSources.VersionRow>) =>
  Option.match(found, {
    onNone: () => null,
    onSome: (version) => ({ commit: version.commit_sha, manifestHash: version.manifest_hash }),
  });

const YamlString = Schema.fromJsonString(Schema.String);

const invalid = (skillName: string, ...problems: ReadonlyArray<string>) =>
  new Skill.SkillInvalid({ skillName, problems });

const encoder = new TextEncoder();

/** The `SKILL.md` a new skill starts from. */
export const templateOf = (name: string, description: string) =>
  Effect.map(
    // A JSON string is a YAML double-quoted scalar, so any description stays one value.
    Schema.encodeEffect(YamlString)(description),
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
  ).pipe(Effect.orDie);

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

export const make = Effect.fn("LocalSkills.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventBus.EventBus;
  const sources = yield* SkillSources.SkillSources;
  const store = yield* SkillStore.SkillStore;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const findSource = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String }),
    Result: SkillSources.SourceRow,
    execute: ({ organizationId, sourceId }) => sql`
      ${sql.literal(SkillSources.selectSources)} WHERE s.organization_id = ${organizationId} AND s.id = ${sourceId}
    `,
  });

  const findVersionsAt = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Schema.String, sourceId: Schema.String, commit: Schema.String }),
    Result: SkillSources.VersionRow,
    execute: ({ organizationId, sourceId, commit }) => sql`
      ${sql.literal(SkillSources.selectVersions)}
      WHERE v.organization_id = ${organizationId} AND v.source_id = ${sourceId} AND v.commit_sha = ${commit}
      ORDER BY v.skill_name
    `,
  });

  const findVersion = SqlSchema.findOneOption({
    Request: Schema.Struct({
      organizationId: Schema.String,
      sourceId: Schema.String,
      commit: Schema.String,
      skillName: Schema.String,
    }),
    Result: SkillSources.VersionRow,
    execute: ({ organizationId, sourceId, commit, skillName }) => sql`
      ${sql.literal(SkillSources.selectVersions)}
      WHERE v.organization_id = ${organizationId} AND v.source_id = ${sourceId} AND v.commit_sha = ${commit}
        AND v.skill_name = ${skillName}
    `,
  });

  const sourceRow = Effect.fn("LocalSkills.sourceRow")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
  ) {
    const found = yield* findSource({ organizationId, sourceId });
    if (Option.isNone(found)) {
      return yield* new Skill.SkillSourceNotFound({ sourceId });
    }
    return found.value;
  });

  const localRow = Effect.fn("LocalSkills.localRow")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    if (row.kind !== "local") {
      return yield* new Skill.SkillSourceNotLocal({ sourceId });
    }
    return row;
  });

  /** The version of `skillName` at `commit`, or `SkillVersionNotFound`. */
  const versionAt = Effect.fn("LocalSkills.versionAt")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skillName: Resource.SkillName,
    commit: string | null,
  ) {
    const found = commit === null ? Option.none() : yield* findVersion({ organizationId, sourceId, commit, skillName });
    if (Option.isNone(found)) {
      return yield* new Skill.SkillVersionNotFound({ sourceId, commit, skillName });
    }
    return found.value;
  });

  const fileBytes = Effect.fn("LocalSkills.fileBytes")(function* (hash: string) {
    const bytes = yield* sources.blob(SkillSources.asBlobHash(hash));
    if (Option.isNone(bytes)) {
      return yield* Effect.die(`Blob ${hash} is missing from the blob store`);
    }
    return bytes.value;
  });

  /** Every file of a stored version, with its bytes. */
  const filesOf = Effect.fn("LocalSkills.filesOf")(function* (manifestHash: string) {
    const { files } = yield* sources.manifest(SkillSources.asBlobHash(manifestHash));
    return yield* Effect.forEach(files, (file) =>
      Effect.map(fileBytes(file.hash), (bytes): FileBytes => ({ path: file.path, executable: file.executable, bytes })),
    );
  });

  /**
   * Checks the files of a skill as an import would (limits, a `SKILL.md` the SDK accepts under the skill's name) and
   * puts them and their manifest in the blob store.
   */
  const prepare = Effect.fn("LocalSkills.prepare")(function* (
    name: Resource.SkillName,
    files: ReadonlyArray<FileBytes>,
    origin: Skill.SkillOrigin | null,
  ) {
    const problems: Array<string> = [];
    const seen = new Set<string>();
    for (const file of files) {
      if (seen.has(file.path)) {
        problems.push(`${file.path} is there twice`);
      }
      seen.add(file.path);
    }
    // A path that is a file and a directory both (`a` and `a/b`) cannot be checked out.
    for (const path of seen) {
      if ([...seen].some((other) => other.startsWith(`${path}/`))) {
        problems.push(`${path} is a file and a directory`);
      }
    }
    if (files.length > SkillTree.limits.files) {
      problems.push(`More than ${SkillTree.limits.files} files`);
    }
    const totalSize = files.reduce((total, file) => total + file.bytes.byteLength, 0);
    if (totalSize > SkillTree.limits.bytes) {
      problems.push("More than 16 MiB");
    }
    const skillMd = files.find((file) => file.path === "SKILL.md");
    if (skillMd === undefined) {
      problems.push("A skill needs a SKILL.md");
    }
    if (problems.length > 0 || skillMd === undefined) {
      return yield* invalid(name, ...problems);
    }
    const frontmatter = yield* McpSkills.parseFrontmatter(name, skillMd.bytes).pipe(
      Effect.mapError((error) => invalid(name, ...error.problems.map((problem) => `SKILL.md: ${problem}`))),
    );
    const manifestHash = yield* store.putFiles(files);
    const entry: Entry = {
      name,
      manifestHash,
      description: McpSkills.descriptionOf(frontmatter),
      frontmatter,
      fileCount: files.length,
      totalSize,
      origin,
    };
    return entry;
  });

  /** An agx hub commit name: the SHA-256 of what it holds, its parent, author, time and a nonce, so none repeats. */
  const commitName = Effect.fn("LocalSkills.commitName")(function* (
    parent: string | null,
    author: Skill.VersionAuthor,
    message: string,
    entries: ReadonlyArray<Entry>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const nonce = Hex.encode(yield* random.randomBytes(16));
    const lines = [
      `parent ${parent ?? "none"}`,
      `author ${author.id}`,
      `time ${now}`,
      `nonce ${nonce}`,
      ...entries.map((entry) => `skill ${entry.name} ${entry.manifestHash}`),
      "",
      message,
    ];
    // SHA-256 in lowercase hex is 64 hex digits, which `CommitSha` accepts.
    return yield* digest.digestHex(Digest.sha256, encoder.encode(lines.join("\n")));
  });

  /**
   * Inside a transaction: makes a commit of a local source from its locked commit's versions, as `change` turns them
   * into the next ones, and moves the lock to it.
   */
  const commitIn = Effect.fn("LocalSkills.commitIn")(function* <E>(
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    author: Skill.VersionAuthor,
    message: string,
    change: (
      current: ReadonlyArray<SkillSources.VersionRow>,
      head: Skill.CommitSha | null,
    ) => Effect.Effect<ReadonlyArray<Entry>, E>,
  ) {
    // Saves of one source run in turn.
    yield* store.lock(organizationId, sourceId);
    const row = yield* localRow(organizationId, sourceId);
    const head = row.locked_commit;
    const current = head === null ? [] : yield* findVersionsAt({ organizationId, sourceId, commit: head });
    const next = (yield* change(current, head)).toSorted(Order.mapInput(Order.String, (row) => row.name));
    const commit = yield* commitName(head, author, message, next);
    yield* sql`
      INSERT INTO skill_imports (organization_id, source_id, commit_sha, resolved_ref, author_id, author_name, message)
      VALUES (${organizationId}, ${sourceId}, ${commit}, 'local', ${author.id}, ${author.name}, ${message})
    `;
    for (const entry of next) {
      yield* store.insertVersion({ organizationId, sourceId, commit, path: entry.name, ...entry });
    }
    yield* sql`
      UPDATE skill_sources SET locked_commit = ${commit}, latest_commit = ${commit}
      WHERE organization_id = ${organizationId} AND id = ${sourceId}
    `;
    return commit;
  });

  /** Commits in a transaction of its own, then announces it. */
  const commit = <E>(
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    author: Skill.VersionAuthor,
    message: string,
    change: (
      current: ReadonlyArray<SkillSources.VersionRow>,
      head: Skill.CommitSha | null,
    ) => Effect.Effect<ReadonlyArray<Entry>, E>,
  ) =>
    sql
      .withTransaction(commitIn(organizationId, sourceId, author, message, change))
      .pipe(Effect.tap(() => store.announce(organizationId, sourceId)));

  /** The skill as just committed, which is there. */
  const detail = (organizationId: Session.OrganizationId, sourceId: Skill.SkillSourceId, name: Resource.SkillName) =>
    sources
      .skill(organizationId, sourceId, name, Option.none())
      .pipe(Effect.catchTags({ SkillSourceNotFound: Effect.die, SkillVersionNotFound: Effect.die }));

  // Sources

  const insertSource = (
    organizationId: Session.OrganizationId,
    request: { readonly id: Skill.SkillSourceId; readonly name: string },
    ownerId: Session.UserId | null,
  ) =>
    Effect.gen(function* () {
      const inserted = yield* sql<{ id: string }>`
        INSERT INTO skill_sources (organization_id, id, name, kind, subpath, owner_user_id)
        VALUES (${organizationId}, ${request.id}, ${request.name}, 'local', '', ${ownerId})
        ON CONFLICT DO NOTHING
        RETURNING id
      `;
      if (inserted.length === 0) {
        return yield* new Skill.SkillSourceIdTaken({ sourceId: request.id });
      }
    });

  const createSource = Effect.fn("LocalSkills.createSource")(function* (
    organizationId: Session.OrganizationId,
    request: Skill.CreateLocalSource,
    creator: Session.UserId | null = null,
  ) {
    if (request.personal === true && creator === null) {
      return yield* Effect.die("A personal source needs its owner");
    }
    yield* insertSource(organizationId, request, request.personal === true ? creator : null);
    const found = yield* sources.get(organizationId, request.id).pipe(Effect.orDie);
    return found.source;
  });

  // Skills

  const createSkill = Effect.fn("LocalSkills.createSkill")(function* <E = never>(
    organizationId: Session.OrganizationId,
    author: Skill.VersionAuthor,
    request: NewSkill,
    options: {
      readonly creator: Session.UserId | null;
      readonly resource?: ((resourceId: Resource.ResourceId) => Effect.Effect<void, E>) | undefined;
    },
  ) {
    const files = yield* resolveDraft(request.name, request.files, new Set());
    const entry = yield* prepare(request.name, files, null);
    const sourceId = Skill.LocalTarget.match(request.target, {
      Existing: ({ sourceId: id }) => id,
      New: ({ id }) => id,
    });
    const { commit: made, resourceId } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const ownerId = yield* Skill.LocalTarget.match(request.target, {
          Existing: ({ sourceId: id }) => Effect.map(localRow(organizationId, id), (row) => row.owner_user_id),
          New: (created) => Effect.as(insertSource(organizationId, created, options.creator), options.creator),
        });
        const commit = yield* commitIn(organizationId, sourceId, author, request.message, (current) =>
          current.some((version) => version.skill_name === request.name)
            ? Effect.fail(new Skill.SkillExists({ sourceId, skillName: request.name }))
            : Effect.succeed([...current.map(entryOf), entry]),
        );
        if (options.resource === undefined) {
          return { commit, resourceId: null };
        }
        const resource = yield* store.insertSkillResource(organizationId, sourceId, entry, ownerId);
        yield* options.resource(resource);
        return { commit, resourceId: resource };
      }),
    );
    yield* store.announce(organizationId, sourceId);
    if (resourceId !== null) {
      yield* events.publish(EventBus.Event.cases.ConfigChanged.make({ organizationId }));
    }
    const created: NewSkillCreated = { sourceId, skillName: request.name, commit: made, resourceId };
    return created;
  });

  /** The versions of a fork's origin a save may take files from: its fork point and what the origin serves now. */
  const upstreamVersions = Effect.fn("LocalSkills.upstreamVersions")(function* (
    organizationId: Session.OrganizationId,
    origin: Skill.SkillOrigin,
  ) {
    const source = yield* findSource({ organizationId, sourceId: origin.sourceId });
    const commits = [origin.commit, ...(Option.isSome(source) ? [source.value.locked_commit] : [])];
    const found = yield* Effect.forEach(commits, (commit) =>
      commit === null
        ? Effect.succeedNone
        : findVersion({ organizationId, sourceId: origin.sourceId, commit, skillName: origin.skillName }),
    );
    return found.flatMap((row) => (Option.isSome(row) ? [row.value] : []));
  });

  /** The bytes of a draft's files; a `Stored` file must be one of `known`, so no other skill's blob is read. */
  const resolveDraft = Effect.fn("LocalSkills.resolveDraft")(function* (
    name: Resource.SkillName,
    files: ReadonlyArray<Skill.DraftFile>,
    known: ReadonlySet<string>,
  ) {
    const problems: Array<string> = [];
    const resolved: Array<FileBytes> = [];
    for (const file of files) {
      const bytes = yield* Skill.FileContent.match(file.content, {
        Text: ({ text }) => Effect.succeedSome(encoder.encode(text)),
        Stored: ({ hash }) => (known.has(hash) ? Effect.asSome(fileBytes(hash)) : Effect.succeedNone),
        Upload: ({ base64 }) => Effect.succeed(Result.getSuccess(Base64.decode(base64))),
      });
      if (Option.isNone(bytes)) {
        problems.push(`${file.path}: no such file to keep, or not base64`);
        continue;
      }
      resolved.push({ path: file.path, executable: file.executable, bytes: bytes.value });
    }
    if (problems.length > 0) {
      return yield* invalid(name, ...problems);
    }
    return resolved;
  });

  const save = Effect.fn("LocalSkills.save")(function* (
    organizationId: Session.OrganizationId,
    author: Skill.VersionAuthor,
    sourceId: Skill.SkillSourceId,
    skillName: Resource.SkillName,
    request: Skill.SaveSkill,
  ) {
    yield* localRow(organizationId, sourceId);
    const base = yield* versionAt(organizationId, sourceId, skillName, request.baseCommit);
    const baseOrigin = SkillSources.originOf(base);
    const upstream = baseOrigin === null ? [] : yield* upstreamVersions(organizationId, baseOrigin);
    const manifests = yield* Effect.forEach([base, ...upstream], (row) =>
      sources.manifest(SkillSources.asBlobHash(row.manifest_hash)),
    );
    const known = new Set(manifests.flatMap((manifest) => manifest.files.map((file) => file.hash)));
    let origin = baseOrigin;
    if (request.originCommit !== undefined) {
      const taken = upstream.find((row) => row.commit_sha === request.originCommit);
      if (baseOrigin === null || taken === undefined) {
        return yield* invalid(skillName, "The upstream version to take is not the fork's origin");
      }
      origin = { sourceId: baseOrigin.sourceId, skillName: baseOrigin.skillName, commit: taken.commit_sha };
    }
    const files = yield* resolveDraft(skillName, request.files, known);
    const entry = yield* prepare(skillName, files, origin);
    yield* commit(organizationId, sourceId, author, request.message, (current, head) => {
      const latest = current.find((row) => row.skill_name === skillName);
      return latest === undefined ||
        latest.manifest_hash !== base.manifest_hash ||
        latest.origin_commit !== base.origin_commit
        ? Effect.fail(new Skill.SkillEditConflict({ skillName, latestCommit: head }))
        : Effect.succeed([...without(current, skillName), entry]);
    });
    return yield* detail(organizationId, sourceId, skillName);
  });

  const restore = Effect.fn("LocalSkills.restore")(function* (
    organizationId: Session.OrganizationId,
    author: Skill.VersionAuthor,
    sourceId: Skill.SkillSourceId,
    skillName: Resource.SkillName,
    request: Skill.RestoreSkill,
  ) {
    yield* localRow(organizationId, sourceId);
    const old = yield* versionAt(organizationId, sourceId, skillName, request.commit);
    const message = request.message ?? `Roll back ${skillName} to ${request.commit.slice(0, 12)}`;
    yield* commit(organizationId, sourceId, author, message, (current) =>
      Effect.succeed([...without(current, skillName), entryOf(old)]),
    );
    return yield* detail(organizationId, sourceId, skillName);
  });

  const remove = Effect.fn("LocalSkills.remove")(function* (
    organizationId: Session.OrganizationId,
    author: Skill.VersionAuthor,
    sourceId: Skill.SkillSourceId,
    skillName: Resource.SkillName,
  ) {
    yield* commit(organizationId, sourceId, author, `Delete ${skillName}`, (current, head) =>
      current.some((row) => row.skill_name === skillName)
        ? Effect.succeed(without(current, skillName))
        : Effect.fail(new Skill.SkillVersionNotFound({ sourceId, commit: head, skillName })),
    );
  });

  const fork = Effect.fn("LocalSkills.fork")(function* (
    organizationId: Session.OrganizationId,
    author: Skill.VersionAuthor,
    sourceId: Skill.SkillSourceId,
    skillName: Resource.SkillName,
    request: Skill.ForkSkill,
    creator: Session.UserId | null = null,
  ) {
    const from = yield* sourceRow(organizationId, sourceId);
    const original = yield* versionAt(organizationId, sourceId, skillName, request.commit ?? from.locked_commit);
    const files = yield* filesOf(original.manifest_hash);
    const renamed =
      request.name === skillName
        ? Option.some(files)
        : Option.map(
            Option.flatMap(
              Option.flatMap(Option.fromUndefinedOr(files.find((file) => file.path === "SKILL.md")), (file) =>
                McpSkills.decodeText(file.bytes),
              ),
              (text) => Skill.renameSkillMd(text, request.name),
            ),
            (text) => files.map((file) => (file.path === "SKILL.md" ? { ...file, bytes: encoder.encode(text) } : file)),
          );
    if (Option.isNone(renamed)) {
      return yield* invalid(request.name, "SKILL.md frontmatter is not a YAML mapping, so its name cannot be set");
    }
    const origin: Skill.SkillOrigin = { sourceId, skillName, commit: original.commit_sha };
    const entry = yield* prepare(request.name, renamed.value, origin);
    const target = Skill.LocalTarget.match(request.target, {
      Existing: ({ sourceId: id }) => id,
      New: ({ id }) => id,
    });
    const message = `Fork ${sourceId}/${skillName} at ${original.commit_sha.slice(0, 12)}`;
    const { commit: forked, resourceId } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const ownerId = yield* Skill.LocalTarget.match(request.target, {
          Existing: ({ sourceId: id }) => Effect.map(localRow(organizationId, id), (row) => row.owner_user_id),
          New: (created) => Effect.as(insertSource(organizationId, created, creator), creator),
        });
        const made = yield* commitIn(organizationId, target, author, message, (current) =>
          current.some((row) => row.skill_name === request.name)
            ? Effect.fail(new Skill.SkillExists({ sourceId: target, skillName: request.name }))
            : Effect.succeed([...current.map(entryOf), entry]),
        );
        const resource = request.createResource
          ? yield* store.insertSkillResource(organizationId, target, entry, ownerId)
          : null;
        return { commit: made, resourceId: resource };
      }),
    );
    yield* store.announce(organizationId, target);
    if (resourceId !== null) {
      yield* events.publish(EventBus.Event.cases.ConfigChanged.make({ organizationId }));
    }
    const result: Skill.Forked = { sourceId: target, skillName: request.name, commit: forked, resourceId };
    return result;
  });

  const upstream = Effect.fn("LocalSkills.upstream")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skillName: Resource.SkillName,
  ) {
    const row = yield* sourceRow(organizationId, sourceId);
    const head = yield* versionAt(organizationId, sourceId, skillName, row.locked_commit);
    const origin = SkillSources.originOf(head);
    if (origin === null) {
      return null;
    }
    const forkPoint = versionOf(
      yield* findVersion({
        organizationId,
        sourceId: origin.sourceId,
        commit: origin.commit,
        skillName: origin.skillName,
      }),
    );
    const source = yield* findSource({ organizationId, sourceId: origin.sourceId });
    const locked = Option.isSome(source) ? source.value.locked_commit : null;
    const current =
      locked === null
        ? null
        : versionOf(
            yield* findVersion({
              organizationId,
              sourceId: origin.sourceId,
              commit: locked,
              skillName: origin.skillName,
            }),
          );
    const problem = Option.isNone(source)
      ? `The source ${origin.sourceId} was deleted`
      : current === null
        ? `${origin.sourceId} no longer has a skill ${origin.skillName}`
        : forkPoint === null
          ? `${origin.sourceId} no longer has the version forked`
          : null;
    const status: Skill.UpstreamStatus = {
      origin,
      forkPoint,
      current,
      changed: forkPoint !== null && current !== null && forkPoint.manifestHash !== current.manifestHash,
      problem,
    };
    return status;
  });

  const validate = Effect.fn("LocalSkills.validate")(function* (request: Skill.ValidateSkill) {
    const problems = yield* McpSkills.parseFrontmatter(request.name, encoder.encode(request.skillMd)).pipe(
      Effect.match({ onFailure: (error) => error.problems, onSuccess: () => [] }),
    );
    const result: Skill.SkillValidation = { problems };
    return result;
  });

  return LocalSkills.of({ createSource, createSkill, save, restore, remove, fork, upstream, validate });
});

export const layer: Layer.Layer<
  LocalSkills,
  never,
  SqlClient.SqlClient | EventBus.EventBus | SkillSources.SkillSources | SkillStore.SkillStore
> = Layer.effect(LocalSkills, make()).pipe(
  Layer.provide(Digest.layerWebCrypto),
  Layer.provide(SecureRandom.layerWebCrypto),
);
