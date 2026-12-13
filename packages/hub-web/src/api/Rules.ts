import type * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const create = Effect.fn("Rules.create")(function* (payload: Rule.CreateRule) {
  const api = yield* HubClient;
  return yield* api.rules.create({ payload });
});

export const update = Effect.fn("Rules.update")(function* (ruleId: Rule.RuleId, payload: Rule.UpdateRule) {
  const api = yield* HubClient;
  return yield* api.rules.update({ params: { ruleId }, payload });
});

export const edit = Effect.fn("Rules.edit")(function* (ruleId: Rule.RuleId, payload: Rule.EditRule) {
  const api = yield* HubClient;
  return yield* api.rules.edit({ params: { ruleId }, payload });
});

export const remove = Effect.fn("Rules.remove")(function* (ruleId: Rule.RuleId) {
  const api = yield* HubClient;
  return yield* api.rules.delete({ params: { ruleId } });
});

/** Turns targets on or off for an owner, the way a switch does: agx hub writes or changes the rule that does it. */
export const setState = Effect.fn("Rules.setState")(function* (payload: Selection.SetState) {
  const api = yield* HubClient;
  return yield* api.rules.setState({ payload });
});
