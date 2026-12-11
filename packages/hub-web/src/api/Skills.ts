import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Skill from "@agx-hub/domain/Skill";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

/** What a source's repository holds, read before importing it. */
export const preview = Effect.fn("Skills.preview")(function* (spec: Skill.SourceSpec) {
  const api = yield* HubClient;
  return yield* api.skills.preview({ payload: spec });
});

/**
 * Imports a source. What an import adds is on for whoever imported it: with `createResources`, one rule over the
 * source's tag, which also picks up the skills a later import of the same source adds.
 */
export const importSource = Effect.fn("Skills.importSource")(function* (payload: Skill.CreateSkillSource) {
  const api = yield* HubClient;
  const source = yield* api.skills.create({ payload });
  if (!payload.createResources) {
    return source;
  }
  const [label] = Resource.autoLabels(
    Resource.ResourceSpec.cases.Skill.make({ sourceId: source.id, skillName: null, servedName: null }),
    { id: source.id, repositoryUrl: source.git?.repositoryUrl ?? null },
  );
  if (label !== undefined) {
    yield* api.rules.setState({
      payload: {
        owner: Rule.Owner.cases.User.make({}),
        action: "add",
        targets: [Bundle.Item.cases.Label.make({ label })],
      },
    });
  }
  return source;
});

export const update = Effect.fn("Skills.update")(function* (
  sourceId: Skill.SkillSourceId,
  payload: Skill.UpdateSkillSource,
) {
  const api = yield* HubClient;
  return yield* api.skills.update({ params: { sourceId }, payload });
});

export const remove = Effect.fn("Skills.remove")(function* (sourceId: Skill.SkillSourceId) {
  const api = yield* HubClient;
  return yield* api.skills.delete({ params: { sourceId } });
});

/** Checks a Git source for a newer commit now, instead of at its next scheduled check. */
export const check = Effect.fn("Skills.check")(function* (sourceId: Skill.SkillSourceId) {
  const api = yield* HubClient;
  return yield* api.skills.check({ params: { sourceId } });
});

/** Locks a Git source at one of its imports. */
export const rollback = Effect.fn("Skills.rollback")(function* (
  sourceId: Skill.SkillSourceId,
  commit: Skill.CommitSha,
) {
  const api = yield* HubClient;
  return yield* api.skills.rollback({ params: { sourceId }, payload: { commit } });
});

/**
 * Goes back to an earlier version of a skill: a local source saves a new version equal to it, a Git source locks the
 * whole source at that commit.
 */
export const rollbackSkill = Effect.fn("Skills.rollbackSkill")(function* (options: {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: string;
  readonly commit: Skill.CommitSha;
  readonly local: boolean;
}) {
  const api = yield* HubClient;
  const { sourceId, skillName, commit } = options;
  if (options.local) {
    yield* api.skills.restore({ params: { sourceId, skillName }, payload: { commit } });
  } else {
    yield* api.skills.rollback({ params: { sourceId }, payload: { commit } });
  }
});

export const createSkill = Effect.fn("Skills.createSkill")(function* (payload: Skill.CreateLocalSkill) {
  const api = yield* HubClient;
  return yield* api.skills.createSkill({ payload });
});

export const removeSkill = Effect.fn("Skills.removeSkill")(function* (
  sourceId: Skill.SkillSourceId,
  skillName: string,
) {
  const api = yield* HubClient;
  return yield* api.skills.deleteSkill({ params: { sourceId, skillName } });
});

/** Saves the editor's files as a new version of a local skill. */
export const save = Effect.fn("Skills.save")(function* (
  sourceId: Skill.SkillSourceId,
  skillName: string,
  payload: Skill.SaveSkill,
) {
  const api = yield* HubClient;
  return yield* api.skills.save({ params: { sourceId, skillName }, payload });
});

/** Copies a skill's version into a local source, where it can be edited. */
export const fork = Effect.fn("Skills.fork")(function* (
  sourceId: Skill.SkillSourceId,
  skillName: string,
  payload: Skill.ForkSkill,
) {
  const api = yield* HubClient;
  return yield* api.skills.fork({ params: { sourceId, skillName }, payload });
});

/** What agx hub finds wrong with a skill's `SKILL.md`. */
export const validate = Effect.fn("Skills.validate")(function* (payload: Skill.ValidateSkill) {
  const api = yield* HubClient;
  return yield* api.skills.validate({ payload });
});
