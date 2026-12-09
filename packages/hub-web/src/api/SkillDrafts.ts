/**
 * Drafts of the skill editor, kept in this browser so a reload or a closed tab does not lose them: one per skill, with
 * the version it was started from, in IndexedDB (uploads make them too big for `localStorage`). Values are decoded
 * through a schema when read; a draft that does not decode is dropped.
 */
import * as Skill from "@agx-hub/domain/Skill";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Schema from "effect/Schema";

/** One file of a draft, as the editor holds it (`FileState`). */
const DraftFile = Schema.Struct({
  path: Schema.String,
  executable: Schema.Boolean,
  text: Schema.NullOr(Schema.String),
  hash: Schema.NullOr(Schema.String),
  upload: Schema.NullOr(Schema.String),
  size: Schema.Finite,
});

export const StoredDraft = Schema.Struct({
  sourceId: Schema.String,
  skillName: Schema.String,
  /** The version the draft was started from; the editor warns when the skill has moved on since. */
  baseCommit: Skill.CommitSha,
  /** The upstream commit whose files were taken in, for a fork. */
  taken: Schema.NullOr(Skill.CommitSha),
  files: Schema.Array(DraftFile),
  savedAt: Schema.DateTimeUtc,
});
export interface StoredDraft extends Schema.Schema.Type<typeof StoredDraft> {}

/** A draft as the editor writes it; the store stamps the time. */
export type DraftInput = Omit<StoredDraft, "savedAt">;

/** Keeping or dropping a draft failed: storage is full, blocked or gone. */
export class SkillDraftError extends Schema.TaggedError<SkillDraftError>()("SkillDraftError", {
  operation: Schema.Literals(["set", "remove"]),
  sourceId: Schema.String,
  skillName: Schema.String,
  cause: Schema.Union([Schema.instanceOf(KeyValueStore.KeyValueStoreError), Schema.instanceOf(Schema.SchemaError)]),
}) {
  override get message(): string {
    const what = this.operation === "set" ? "Could not keep the draft" : "Could not drop the draft";
    return `${what}; this browser may be out of space or block site storage`;
  }
}

export class SkillDrafts extends Context.Service<
  SkillDrafts,
  {
    /** The skill's draft, if this browser keeps one. */
    readonly get: (sourceId: string, skillName: string) => Effect.Effect<Option.Option<StoredDraft>>;
    readonly set: (draft: DraftInput) => Effect.Effect<void, SkillDraftError>;
    readonly remove: (sourceId: string, skillName: string) => Effect.Effect<void, SkillDraftError>;
  }
>()("@agx-hub/web/api/SkillDrafts") {}
