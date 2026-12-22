import * as Client from "@agx-hub/domain/Client";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Memory from "@agx-hub/domain/Memory";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Clients from "../Clients.ts";
import { access } from "../ConfigurationHandlers.ts";
import * as Memories from "./Memories.ts";
import * as MemoryCatalog from "./MemoryCatalog.ts";
import type { Owner } from "./MemoryStore.ts";
import * as ServerConfig from "../ServerConfig.ts";
import * as Unexpected from "../Unexpected.ts";

/** What the web app changes, the person does themselves: no client, no harness, nothing to ask. */
const source: Memory.Source = { clientName: null, harness: null, gitRemote: null };

export const layer = HttpApiBuilder.group(HubApi.HubApi, "memories", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* access;
    const memories = yield* Memories.Memories;
    const clients = yield* Clients.Clients;
    const config = yield* ServerConfig.ServerConfig;
    const owner = Effect.map(member, ({ user, membership }): Owner => ({
      userId: user.id,
      organizationId: membership.id,
    }));

    const requireUsable = Effect.fnUntraced(function* (whose: Owner, place: Memory.Place) {
      if (!(yield* memories.usable(whose, place))) {
        return yield* new Memory.MemoryInvalid({ message: "Pick one of your clients or contexts" });
      }
    });

    /** Applies one change and answers the memory it made. */
    const change = Effect.fnUntraced(function* (whose: Owner, message: string, one: Memories.Change) {
      const [applied] = yield* memories.apply({ owner: whose, places: null, message, source, changes: [one] });
      const id = applied?.id;
      const found = (yield* memories.search({ owner: whose, places: null }, undefined)).find(
        (memory) => memory.id === id,
      );
      return found ?? (yield* Effect.die("A memory just written is there"));
    });

    return handlers
      .handle("list", () =>
        Effect.flatMap(owner, (whose) => memories.search({ owner: whose, places: null }, undefined)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("create", ({ payload }) =>
        Effect.gen(function* () {
          const whose = yield* owner;
          const { place, pinned, ...content } = payload;
          yield* requireUsable(whose, place);
          return yield* change(
            whose,
            `Add ${content.name}`,
            Memories.Change.Create({ content, place, pinned: pinned ?? false }),
          );
        }).pipe(
          // A new memory names no memory it could miss or have read an older version of.
          Effect.catchTags({ MemoryNotFound: Effect.die, MemoryStale: Effect.die }),
          Unexpected.orDie,
        ),
      )
      .handle("update", ({ params, payload }) =>
        Effect.gen(function* () {
          const whose = yield* owner;
          const { version, place, pinned, ...content } = payload;
          yield* requireUsable(whose, place);
          return yield* change(
            whose,
            `Change ${content.name}`,
            Memories.Change.Update({ ref: { id: params.memoryId, version }, content, place, pinned }),
          );
        }).pipe(Unexpected.orDie),
      )
      .handle("delete", ({ params, payload }) =>
        Effect.gen(function* () {
          const whose = yield* owner;
          yield* memories.apply({
            owner: whose,
            places: null,
            message: "Delete a memory",
            source,
            changes: [Memories.Change.Delete({ ref: { id: params.memoryId, version: payload.version } })],
          });
        }).pipe(Unexpected.orDie),
      )
      .handle("versions", ({ params }) =>
        Effect.flatMap(owner, (whose) => memories.versions(whose, params.memoryId)).pipe(Unexpected.orDie),
      )
      .handle("restore", ({ params, payload }) =>
        Effect.flatMap(owner, (whose) => memories.restore(whose, params.memoryId, payload.version)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("catalog", ({ payload }) =>
        Effect.gen(function* () {
          const whose = yield* owner;
          const client = (yield* clients.list(whose.userId)).find(({ id }) => id === payload.clientId);
          if (client === undefined) {
            return yield* new Client.ClientNotFound({ clientId: payload.clientId });
          }
          const text = yield* memories.catalog(
            whose,
            { ...payload, signals: ContextSignal.ofClient(client) },
            MemoryCatalog.limitFor(config.instructionsBudget),
          );
          return { text };
        }).pipe(Unexpected.orDie),
      )
      .handle("batches", () => Effect.flatMap(owner, memories.batches).pipe(Unexpected.orDie))
      .handle("undo", ({ params }) =>
        Effect.flatMap(owner, (whose) => memories.undo(whose, params.batchId)).pipe(Unexpected.orDie),
      );
  }),
);
