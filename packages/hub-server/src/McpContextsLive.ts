import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import type * as Harness from "@agx-hub/domain/Harness";
import * as Selection from "@agx-hub/domain/Selection";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RandomId from "./RandomId.ts";
import { McpContexts } from "./McpContexts.ts";
import type { AgentInfo, Change, ContextId, Grants, Kept, Key } from "./McpContexts.ts";
import { McpContextStore } from "./McpContextStore.ts";
import type { Columns } from "./McpContextStore.ts";

export const noGrants: Grants = { resources: [], tools: [] };

export const makeMcpContexts = Effect.fn("makeMcpContexts")(function* () {
  const store = yield* McpContextStore;
  const random = yield* SecureRandom.SecureRandom;

  /** Inserts the row of `key` with `columns` set, or updates them on the row there is. */
  const upsert = Effect.fn("McpContexts.upsert")(function* (key: Key, columns: Columns) {
    const id = yield* RandomId.make("ctx_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    return yield* store.upsert({ id, key, columns });
  });

  const get = Effect.fn("McpContexts.get")(function* (key: Key) {
    return Option.getOrElse(yield* store.find(key), (): Kept => ({
      context: Selection.Context.cases.None.make({}),
      signals: [],
      harness: null,
      agent: null,
      grants: noGrants,
    }));
  });

  const setAgent = Effect.fn("McpContexts.setAgent")(function* (
    key: Key,
    harness: Harness.HarnessName | null,
    agent: AgentInfo | null,
  ) {
    yield* upsert(key, { harness, agent });
  });

  const set = Effect.fn("McpContexts.set")(function* (key: Key, change: Change) {
    const current = yield* get(key);
    const context = change.context ?? current.context;
    const signals = change.signals === undefined ? current.signals : ContextSignal.union(change.signals);
    yield* upsert(key, { context, signals });
    return { ...current, context, signals };
  });

  const findId = (key: Key) => store.findId(key);

  const ensure = (key: Key) => upsert(key, {});

  const keyOfId = (id: ContextId) => store.findKey(id);

  const grant = Effect.fn("McpContexts.grant")(function* (key: Key, grants: Grants) {
    yield* store.addGrants(yield* ensure(key), grants);
  });

  return McpContexts.of({ get, set, setAgent, findId, ensure, keyOfId, grant });
});

export const McpContextsLive: Layer.Layer<McpContexts, never, McpContextStore> = Layer.effect(
  McpContexts,
  makeMcpContexts(),
).pipe(Layer.provide(SecureRandom.layerWebCrypto));
