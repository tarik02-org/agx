/**
 * Drafts of the skill editor, kept in this browser so a reload or a closed tab does not lose them: one per skill, with
 * the version it was started from, in IndexedDB (uploads make them too big for `localStorage`). Values are decoded
 * through a schema when read; a draft that does not decode is dropped.
 */
import * as Skill from "@agx-hub/domain/Skill";
import * as BrowserKeyValueStore from "@effect/platform-browser/BrowserKeyValueStore";
import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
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
  message: Schema.String,
}) {}

export class SkillDrafts extends Context.Service<
  SkillDrafts,
  {
    /** The skill's draft, if this browser keeps one. */
    readonly get: (sourceId: string, skillName: string) => Effect.Effect<Option.Option<StoredDraft>>;
    readonly set: (draft: DraftInput) => Effect.Effect<void, SkillDraftError>;
    readonly remove: (sourceId: string, skillName: string) => Effect.Effect<void, SkillDraftError>;
  }
>()("@agx-hub/web/api/SkillDrafts") {}

const keyOf = (sourceId: string, skillName: string) => `skill-draft:${sourceId}/${skillName}`;

const failed = (message: string) => () =>
  new SkillDraftError({ message: `${message}; this browser may be out of space or block site storage` });

export const make = Effect.fn("SkillDrafts.make")(function* () {
  const store = KeyValueStore.toSchemaStore(yield* KeyValueStore.KeyValueStore, StoredDraft);
  return SkillDrafts.of({
    get: (sourceId, skillName) =>
      store.get(keyOf(sourceId, skillName)).pipe(
        Effect.catch(() =>
          // A draft that no longer decodes (or a store that cannot be read) is no draft.
          Effect.as(Effect.ignore(store.remove(keyOf(sourceId, skillName))), Option.none()),
        ),
      ),
    set: (draft) =>
      Effect.flatMap(DateTime.now, (savedAt) =>
        store.set(keyOf(draft.sourceId, draft.skillName), { ...draft, savedAt }),
      ).pipe(Effect.mapError(failed("Could not keep the draft"))),
    remove: (sourceId, skillName) =>
      store.remove(keyOf(sourceId, skillName)).pipe(Effect.mapError(failed("Could not drop the draft"))),
  });
});

/** Drafts in IndexedDB; where the browser offers none (or blocks it), they last as long as the page. */
export const layer = Layer.effect(SkillDrafts, make()).pipe(
  Layer.provide(
    BrowserKeyValueStore.layerIndexedDb({ database: "agx-hub" }).pipe(
      Layer.provide(IndexedDb.layerWindow),
      Layer.catchCause(() => KeyValueStore.layerMemory),
    ),
  ),
);

/** Its own runtime, apart from the API's: storage that cannot open must not take the API client down with it. */
const runtime = ManagedRuntime.make(layer);

export const run = <A, E>(use: (drafts: SkillDrafts["Service"]) => Effect.Effect<A, E>): Promise<A> =>
  runtime.runPromise(SkillDrafts.use(use));

/** Runs `use` in the background; the returned function interrupts it (a debounced write superseded by a newer one). */
export const fork = (use: (drafts: SkillDrafts["Service"]) => Effect.Effect<unknown, unknown>): (() => void) => {
  const fiber = runtime.runFork(SkillDrafts.use(use));
  return () => void runtime.runFork(Fiber.interrupt(fiber));
};
