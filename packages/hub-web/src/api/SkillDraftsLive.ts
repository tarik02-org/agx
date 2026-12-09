import * as BrowserKeyValueStore from "@effect/platform-browser/BrowserKeyValueStore";
import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { SkillDraftError, SkillDrafts, StoredDraft } from "./SkillDrafts.ts";

const keyOf = (sourceId: string, skillName: string) => `skill-draft:${sourceId}/${skillName}`;

export const makeSkillDrafts = Effect.fn("makeSkillDrafts")(function* () {
  const store = KeyValueStore.toSchemaStore(yield* KeyValueStore.KeyValueStore, StoredDraft);
  return SkillDrafts.of({
    get: (sourceId, skillName) =>
      store.get(keyOf(sourceId, skillName)).pipe(
        Effect.catchTag(["KeyValueStoreError", "SchemaError"], () =>
          // A draft that no longer decodes (or a store that cannot be read) is no draft.
          store.remove(keyOf(sourceId, skillName)).pipe(
            Effect.catchTag("KeyValueStoreError", () => Effect.void),
            Effect.as(Option.none()),
          ),
        ),
      ),
    set: (draft) =>
      Effect.flatMap(DateTime.now, (savedAt) =>
        store.set(keyOf(draft.sourceId, draft.skillName), { ...draft, savedAt }),
      ).pipe(
        Effect.catchTag(["KeyValueStoreError", "SchemaError"], (cause) =>
          Effect.fail(
            new SkillDraftError({ operation: "set", sourceId: draft.sourceId, skillName: draft.skillName, cause }),
          ),
        ),
      ),
    remove: (sourceId, skillName) =>
      store
        .remove(keyOf(sourceId, skillName))
        .pipe(Effect.mapError((cause) => new SkillDraftError({ operation: "remove", sourceId, skillName, cause }))),
  });
});

/** Drafts in IndexedDB; where the browser offers none (or blocks it), they last as long as the page. */
export const SkillDraftsLive = Layer.effect(SkillDrafts, makeSkillDrafts()).pipe(
  Layer.provide(
    BrowserKeyValueStore.layerIndexedDb({ database: "agx-hub" }).pipe(
      Layer.provide(IndexedDb.layerWindow),
      Layer.catchCause(() => KeyValueStore.layerMemory),
    ),
  ),
);

/** Its own runtime, apart from the API's: storage that cannot open must not take the API client down with it. */
const runtime = ManagedRuntime.make(SkillDraftsLive);

export const run = <A, E>(use: (drafts: SkillDrafts["Service"]) => Effect.Effect<A, E>): Promise<A> =>
  runtime.runPromise(SkillDrafts.use(use));

/** Runs `use` in the background; the returned function interrupts it (a debounced write superseded by a newer one). */
export const fork = (use: (drafts: SkillDrafts["Service"]) => Effect.Effect<unknown, unknown>): (() => void) => {
  const fiber = runtime.runFork(SkillDrafts.use(use));
  return () => void runtime.runFork(Fiber.interrupt(fiber));
};
