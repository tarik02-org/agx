/**
 * The skill sources (`skill_sources`), the commits imported or saved into each (`skill_imports`), and the advisory
 * lock that runs the writes to one source one at a time across replicas.
 */
import * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Database from "./Database.ts";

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
  /** The resolved ref of the locked commit's import. */
  locked_ref: Schema.NullOr(Schema.String),
  latest_commit: Schema.NullOr(Skill.CommitSha),
  last_checked_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  last_check_error: Schema.NullOr(Schema.String),
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});
export type SourceRow = typeof SourceRow.Type;

export const ImportRow = Schema.Struct({
  commit_sha: Skill.CommitSha,
  resolved_ref: Schema.String,
  problems: Schema.Array(Skill.ImportProblem),
  imported_at: Schema.DateTimeUtcFromDate,
  author_id: Schema.NullOr(Schema.String),
  author_name: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type ImportRow = typeof ImportRow.Type;

/** Which source. */
export interface SourceKey {
  readonly organizationId: Session.OrganizationId;
  readonly sourceId: Skill.SkillSourceId;
}

/** Which commit of a source. */
export interface CommitKey extends SourceKey {
  readonly commit: string;
}

export class SkillSourceStore extends Context.Service<
  SkillSourceStore,
  {
    /** The organization's sources, by ID. */
    readonly list: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<SourceRow>, Database.DatabaseError>;
    readonly find: (key: SourceKey) => Effect.Effect<Option.Option<SourceRow>, Database.DatabaseError>;
    /** Every Git source that tracks its ref, in every organization, the longest unchecked first. */
    readonly listTracking: Effect.Effect<ReadonlyArray<SourceKey>, Database.DatabaseError>;
    /** Adds a source: a Git one importing `git`, else a local one. `false` when the ID is taken. */
    readonly insert: (
      source: SourceKey & {
        readonly name: string;
        readonly ownerId: Session.UserId | null;
        readonly git: Skill.SourceSpec | null;
      },
    ) => Effect.Effect<boolean, Database.DatabaseError>;
    readonly rename: (key: SourceKey, name: string) => Effect.Effect<void, Database.DatabaseError>;
    /** Changes what a Git source imports; the repository stays. */
    readonly updateSpec: (key: SourceKey, spec: Skill.SourceSpec) => Effect.Effect<void, Database.DatabaseError>;
    /** Locks a Git source to a commit its ref points to now, as a check that succeeded. */
    readonly lockTo: (key: CommitKey) => Effect.Effect<void, Database.DatabaseError>;
    /** Records a check that left the lock where it is: the commit the ref points to now. */
    readonly recordLatest: (key: CommitKey) => Effect.Effect<void, Database.DatabaseError>;
    /** Records a check that failed. */
    readonly recordError: (key: SourceKey, message: string) => Effect.Effect<void, Database.DatabaseError>;
    /** Moves the lock to an earlier import. */
    readonly rollback: (key: CommitKey) => Effect.Effect<void, Database.DatabaseError>;
    /** Moves a local source to the commit just saved. */
    readonly advance: (key: CommitKey) => Effect.Effect<void, Database.DatabaseError>;
    /** Deletes the source, with its imports and versions (by cascade). */
    readonly remove: (key: SourceKey) => Effect.Effect<void, Database.DatabaseError>;
    /** The source's imports, newest first. */
    readonly listImports: (key: SourceKey) => Effect.Effect<ReadonlyArray<ImportRow>, Database.DatabaseError>;
    readonly hasImport: (key: CommitKey) => Effect.Effect<boolean, Database.DatabaseError>;
    /** Records the import of a Git commit; one the source has already is left as it is. */
    readonly insertImport: (
      key: CommitKey & { readonly resolvedRef: string; readonly problems: ReadonlyArray<Skill.ImportProblem> },
    ) => Effect.Effect<void, Database.DatabaseError>;
    /** Records a commit saved to a local source. */
    readonly insertLocalCommit: (
      key: CommitKey & { readonly author: Skill.VersionAuthor; readonly message: string | null },
    ) => Effect.Effect<void, Database.DatabaseError>;
    readonly removeImport: (key: CommitKey) => Effect.Effect<void, Database.DatabaseError>;
    /** Holds the source's advisory lock until the transaction ends, waiting for it. */
    readonly lock: (key: SourceKey) => Effect.Effect<void, Database.DatabaseError>;
    /** Holds the source's advisory lock until the transaction ends; `false` when another one holds it. */
    readonly tryLock: (key: SourceKey) => Effect.Effect<boolean, Database.DatabaseError>;
  }
>()("@agx-hub/server/SkillSourceStore") {}
