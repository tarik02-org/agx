import * as Bundle from "@agx-hub/domain/Bundle";
import type * as Memory from "@agx-hub/domain/Memory";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

/** Adds the organization's memory resource, under an ID nothing else has, and turns it on for the signed-in user. */
export const setUp = Effect.fn("Memories.setUp")(function* () {
  const api = yield* HubClient;
  const taken = new Set((yield* api.resources.list()).map((resource): string => resource.id));
  const created = yield* api.resources.create({
    payload: {
      id: Resource.ResourceId.make(Resource.uniqueSlug("memory", taken)),
      name: "Memory",
      description: "Lets agents keep and read your memories between sessions",
      spec: Resource.ResourceSpec.cases.Memory.make({}),
    },
  });
  yield* api.rules.setState({
    payload: {
      owner: Rule.Owner.cases.User.make({}),
      action: "add",
      targets: [Bundle.Item.cases.Resource.make({ resourceId: created.id })],
    },
  });
});

export const create = Effect.fn("Memories.create")(function* (payload: Memory.CreateMemory) {
  const api = yield* HubClient;
  return yield* api.memories.create({ payload });
});

export const update = Effect.fn("Memories.update")(function* (memoryId: Memory.MemoryId, payload: Memory.UpdateMemory) {
  const api = yield* HubClient;
  return yield* api.memories.update({ params: { memoryId }, payload });
});

export const remove = Effect.fn("Memories.remove")(function* (memory: Memory.Memory) {
  const api = yield* HubClient;
  return yield* api.memories.delete({ params: { memoryId: memory.id }, payload: { version: memory.version } });
});

export const restore = Effect.fn("Memories.restore")(function* (memoryId: Memory.MemoryId, version: number) {
  const api = yield* HubClient;
  return yield* api.memories.restore({ params: { memoryId }, payload: { version } });
});

export const undo = Effect.fn("Memories.undo")(function* (batchId: Memory.BatchId) {
  const api = yield* HubClient;
  return yield* api.memories.undo({ params: { batchId } });
});
