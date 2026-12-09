import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const create = Effect.fn("Teams.create")(function* (name: string) {
  const api = yield* HubClient;
  return yield* api.teams.create({ payload: { name } });
});

export const rename = Effect.fn("Teams.rename")(function* (teamId: Team.TeamId, name: string) {
  const api = yield* HubClient;
  return yield* api.teams.update({ params: { teamId }, payload: { name } });
});

export const remove = Effect.fn("Teams.remove")(function* (teamId: Team.TeamId) {
  const api = yield* HubClient;
  return yield* api.teams.delete({ params: { teamId } });
});

export const addMember = Effect.fn("Teams.addMember")(function* (teamId: Team.TeamId, userId: Session.UserId) {
  const api = yield* HubClient;
  return yield* api.teams.addMember({ params: { teamId }, payload: { userId } });
});

export const removeMember = Effect.fn("Teams.removeMember")(function* (teamId: Team.TeamId, userId: Session.UserId) {
  const api = yield* HubClient;
  return yield* api.teams.removeMember({ params: { teamId, userId } });
});
