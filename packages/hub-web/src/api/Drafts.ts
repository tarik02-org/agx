/** The skill editor's drafts in this browser (`SkillDrafts`), run on `draftsRuntime`. */
import * as Effect from "effect/Effect";
import { SkillDrafts } from "./SkillDrafts.ts";
import type { DraftInput } from "./SkillDrafts.ts";

/** The skill's draft, if this browser keeps one. */
export const find = Effect.fn("Drafts.find")(function* (sourceId: string, skillName: string) {
  const drafts = yield* SkillDrafts;
  return yield* drafts.get(sourceId, skillName);
});

export const keep = Effect.fn("Drafts.keep")(function* (draft: DraftInput) {
  const drafts = yield* SkillDrafts;
  return yield* drafts.set(draft);
});

export const discard = Effect.fn("Drafts.discard")(function* (sourceId: string, skillName: string) {
  const drafts = yield* SkillDrafts;
  return yield* drafts.remove(sourceId, skillName);
});
