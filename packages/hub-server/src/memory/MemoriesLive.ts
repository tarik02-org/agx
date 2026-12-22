import * as Memory from "@agx-hub/domain/Memory";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import { ClientStore } from "../ClientStore.ts";
import { ContextStore } from "../ContextStore.ts";
import { Change, Memories } from "./Memories.ts";
import type { Applied, Batch, Patch, Reach, Ref } from "./Memories.ts";
import * as MemoryCatalog from "./MemoryCatalog.ts";
import * as MemoryPlaces from "./MemoryPlaces.ts";
import { MemoryStore } from "./MemoryStore.ts";
import type { Changed, Owner, State } from "./MemoryStore.ts";
import * as RandomId from "../RandomId.ts";
import * as Transactions from "../Transactions.ts";

/** How many batches the web app shows. */
const latestBatches = 50;

/** A version a batch writes. */
interface Planned {
  readonly id: Memory.MemoryId;
  readonly version: number;
  readonly state: State;
  readonly action: Memory.Action;
}

const webApp: Memory.Source = { clientName: null, harness: null, gitRemote: null };

const refsOf = Change.$match({
  Create: (): ReadonlyArray<Ref> => [],
  Update: ({ ref }): ReadonlyArray<Ref> => [ref],
  Merge: ({ refs }): ReadonlyArray<Ref> => refs,
  Delete: ({ ref }): ReadonlyArray<Ref> => [ref],
});

const stateOf = (memory: Memory.Memory): State => ({
  name: memory.name,
  description: memory.description,
  type: memory.type,
  body: memory.body,
  origin: memory.origin,
  place: memory.place,
  pinned: memory.pinned,
  deleted: false,
});

const isGlobal = Memory.Place.guards.Global;

const contentOf = (state: Memory.Content, patch: Patch): Memory.Content => ({
  name: patch.name ?? state.name,
  description: patch.description ?? state.description,
  type: patch.type ?? state.type,
  body: patch.body ?? state.body,
  origin: patch.origin === undefined ? state.origin : patch.origin,
});

/** Why merged memories were kept, each reason once, as far as they fit. */
const originsOf = (memories: ReadonlyArray<Memory.Memory>): string | null => {
  const origins = new Set(memories.flatMap(({ origin }) => (origin === null ? [] : [origin])));
  const joined = [...origins].join("\n\n").slice(0, 1000).trim();
  return joined === "" ? null : joined;
};

const placed = (place: Memory.Place, name: string) => `${MemoryPlaces.keyOf(place)}\n${name}`;

const label = (memory: { readonly name: string; readonly place: Memory.Place }) =>
  `${Memory.scopeOf(memory.place)} memory ${memory.name}`;

/** The state before a batch: deleted for what it created, `None` when that version is no longer kept. */
const target = (change: Changed): Option.Option<State> =>
  change.version === 1 ? Option.some({ ...change.after, deleted: true }) : change.before;
// What frees a name goes before what takes one: created memories go, changed ones change back, deleted ones return.
const phase = (change: Changed) => (change.version === 1 ? 0 : change.after.deleted ? 2 : 1);

export const makeMemories = Effect.fn("makeMemories")(function* () {
  const store = yield* MemoryStore;
  const clients = yield* ClientStore;
  const contexts = yield* ContextStore;
  const transactions = yield* Transactions.Transactions;
  const random = yield* SecureRandom.SecureRandom;

  const newId = (prefix: "mem_" | "mba_") =>
    RandomId.make(prefix).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

  /** The organization's named contexts and the person's own; an owner's sight of others' is not theirs to use. */
  const contextsOf = (owner: Owner) =>
    Effect.map(contexts.list(owner.organizationId), (all) =>
      all.filter(({ ownerId }) => ownerId === null || ownerId === owner.userId),
    );

  /** Whether a place is there for the person: tells of any number of places for two queries. */
  const usablePlaces = Effect.fnUntraced(function* (owner: Owner) {
    const own = new Set<string>(yield* clients.idsIn(owner));
    const named = new Set<string>((yield* contextsOf(owner)).map(({ id }) => id));
    return (place: Memory.Place): boolean =>
      Memory.Place.match(place, {
        Global: () => true,
        Machine: ({ clientId }) => own.has(clientId),
        Context: ({ contextId }) => named.has(contextId),
        Repo: () => true,
        Project: ({ clientId }) => own.has(clientId),
      });
  });

  const usable = Effect.fn("Memories.usable")(function* (owner: Owner, place: Memory.Place) {
    return (yield* usablePlaces(owner))(place);
  });

  const locate = Effect.fn("Memories.locate")(function* (owner: Owner, session: MemoryPlaces.Session) {
    return { ...session, contexts: MemoryPlaces.matching(yield* contextsOf(owner), session) };
  });

  /** The versions a batch writes, in an order in which no name is taken twice on the way, and what it asks. */
  const plan = Effect.fn("Memories.plan")(function* (batch: Batch) {
    const all = yield* store.list(batch.owner, null);
    const reach = batch.places === null ? null : new Set(batch.places.map(MemoryPlaces.keyOf));
    const found = new Map(
      all
        .filter((memory) => reach === null || reach.has(MemoryPlaces.keyOf(memory.place)))
        .map((memory) => [memory.id, memory] as const),
    );

    const refs = batch.changes.flatMap(refsOf);
    if (new Set(refs.map((ref) => ref.id)).size < refs.length) {
      return yield* new Memory.MemoryInvalid({ message: "Name each memory in one change only" });
    }
    const stale: Array<{ readonly id: Memory.MemoryId; readonly name: string; readonly version: number }> = [];
    for (const ref of refs) {
      const memory = found.get(ref.id);
      if (memory === undefined) {
        return yield* new Memory.MemoryNotFound({ memoryId: ref.id });
      }
      if (memory.version !== ref.version) {
        stale.push({ id: memory.id, name: memory.name, version: memory.version });
      }
    }
    if (stale.length > 0) {
      return yield* new Memory.MemoryStale({ memories: stale });
    }

    const names = new Map(
      all.map((memory) => [placed(memory.place, memory.name), { id: memory.id, version: memory.version }] as const),
    );
    let count = all.length;
    const writes: Array<Planned> = [];
    const asks: Array<string> = [];

    const memoryOf = (ref: Ref) =>
      Effect.fromNullishOr(found.get(ref.id)).pipe(
        Effect.mapError(() => new Memory.MemoryNotFound({ memoryId: ref.id })),
      );
    const remove = (memory: Memory.Memory, action: "deleted" | "merged") => {
      names.delete(placed(memory.place, memory.name));
      count -= 1;
      writes.push({ id: memory.id, version: memory.version + 1, state: { ...stateOf(memory), deleted: true }, action });
    };
    const put = Effect.fnUntraced(function* (
      before: Memory.Memory | null,
      state: State,
      action: "created" | "updated" | "merged",
    ) {
      const key = placed(state.place, state.name);
      const holder = names.get(key);
      if (holder !== undefined && holder.id !== before?.id) {
        return yield* new Memory.MemoryNameTaken({
          takenName: state.name,
          scope: Memory.scopeOf(state.place),
          memoryId: holder.id,
          version: holder.version,
        });
      }
      const id = before?.id ?? Memory.MemoryId.make(yield* newId("mem_"));
      const version = (before?.version ?? 0) + 1;
      if (before !== null) {
        names.delete(placed(before.place, before.name));
      }
      names.set(key, { id, version });
      writes.push({ id, version, state, action });
    });

    // Deletions first: they free names and room for the other changes.
    const changes = batch.changes.toSorted(
      Order.mapInput(Order.Number, (change: Change) => (Change.$is("Delete")(change) ? 0 : 1)),
    );
    for (const change of changes) {
      yield* Change.$match(change, {
        Delete: ({ ref }) =>
          Effect.map(memoryOf(ref), (memory) => {
            asks.push(`Delete the ${label(memory)}: ${memory.description}`);
            remove(memory, "deleted");
          }),
        Create: ({ content, place, pinned }) =>
          Effect.suspend(() => {
            const state = { ...content, place: MemoryPlaces.normalize(place), pinned, deleted: false };
            if (isGlobal(place)) {
              asks.push(`Add the ${label(state)}: ${state.description}`);
            }
            count += 1;
            return put(null, state, "created");
          }),
        Update: ({ ref, content, place, pinned }) =>
          Effect.flatMap(memoryOf(ref), (memory) => {
            const state: State = {
              ...contentOf(memory, content),
              place: place === undefined ? memory.place : MemoryPlaces.normalize(place),
              pinned: pinned ?? memory.pinned,
              deleted: false,
            };
            if (isGlobal(memory.place) || isGlobal(state.place)) {
              const moved = Memory.scopeOf(memory.place) === Memory.scopeOf(state.place) ? "" : ` to ${label(state)}`;
              asks.push(`Change the ${label(memory)}${moved}: ${state.description}`);
            }
            return put(memory, state, "updated");
          }),
        Merge: ({ refs, content, place }) =>
          Effect.gen(function* () {
            const memories = yield* Effect.forEach(refs, memoryOf);
            const [kept, ...others] = memories;
            if (kept === undefined || others.length === 0) {
              return yield* new Memory.MemoryInvalid({ message: "Merge two memories or more" });
            }
            const state: State = {
              ...content,
              origin: content.origin ?? originsOf(memories),
              place: place === undefined ? kept.place : MemoryPlaces.normalize(place),
              pinned: memories.some((memory) => memory.pinned),
              deleted: false,
            };
            if (isGlobal(state.place) || memories.some((memory) => isGlobal(memory.place))) {
              asks.push(
                `Merge the ${memories.map(label).join(", the ")} into the ${label(state)}: ${state.description}`,
              );
            }
            for (const other of others) {
              remove(other, "merged");
            }
            return yield* put(kept, state, "merged");
          }),
      });
    }
    if (count > Memory.maxMemories && count > all.length) {
      return yield* new Memory.MemoryInvalid({
        message: `You may keep ${Memory.maxMemories} memories: merge or delete some first`,
      });
    }
    return { writes, asks };
  });

  const commit = Effect.fnUntraced(function* (
    owner: Owner,
    message: string,
    source: Memory.Source,
    writes: ReadonlyArray<Planned>,
  ) {
    const at = yield* DateTime.now;
    const batchId = Memory.BatchId.make(yield* newId("mba_"));
    yield* store.insertBatch({ id: batchId, owner, message, source, at });
    yield* Effect.forEach(writes, (write) => store.write({ ...write, owner, batchId, at }), { discard: true });
  });

  const search = Effect.fn("Memories.search")(function* ({ owner, places }: Reach, query: string | undefined) {
    if (query === undefined || query.trim() === "") {
      return (yield* store.list(owner, places)).toSorted(MemoryCatalog.order);
    }
    const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
    return yield* store.search({ owner, places, words });
  });

  const read = Effect.fn("Memories.read")(function* (
    { owner, places }: Reach,
    { ids, names }: { readonly ids: ReadonlyArray<Memory.MemoryId>; readonly names: ReadonlyArray<string> },
  ) {
    const reached = yield* store.list(owner, places);
    const missing = ids.find((id) => !reached.some((memory) => memory.id === id));
    if (missing !== undefined) {
      return yield* new Memory.MemoryNotFound({ memoryId: missing });
    }
    const found = reached
      .filter((memory) => ids.includes(memory.id) || names.includes(memory.name))
      .toSorted(MemoryCatalog.order);
    yield* store.touch(
      owner,
      found.map((memory) => memory.id),
      yield* DateTime.now,
    );
    return found;
  });

  const asks = Effect.fn("Memories.asks")(function* (batch: Batch) {
    return (yield* plan(batch)).asks;
  });

  const apply = Effect.fn("Memories.apply")(function* (batch: Batch) {
    yield* store.lock(batch.owner);
    const { writes } = yield* plan(batch);
    if (writes.length > 0) {
      yield* commit(batch.owner, batch.message, batch.source, writes);
    }
    return writes.map((write): Applied => ({
      id: write.id,
      version: write.version,
      name: write.state.name,
      scope: Memory.scopeOf(write.state.place),
      action: write.action,
    }));
  }, transactions.run);

  const versions = Effect.fn("Memories.versions")(function* (owner: Owner, id: Memory.MemoryId) {
    const found = yield* store.versions(owner, id);
    if (found.length === 0) {
      return yield* new Memory.MemoryNotFound({ memoryId: id });
    }
    return found;
  });

  const restore = Effect.fn("Memories.restore")(function* (owner: Owner, id: Memory.MemoryId, version: number) {
    yield* store.lock(owner);
    const history = yield* versions(owner, id);
    const latest = history[0];
    const wanted = history.find((entry) => entry.version === version);
    if (latest === undefined || wanted === undefined) {
      return yield* new Memory.MemoryNotFound({ memoryId: id });
    }
    if (!(yield* usable(owner, wanted.place))) {
      return yield* new Memory.MemoryInvalid({ message: "The client or context this version was for is gone" });
    }
    const holder = (yield* store.list(owner, [wanted.place])).find(
      (memory) => memory.name === wanted.name && memory.id !== id,
    );
    if (holder !== undefined) {
      return yield* new Memory.MemoryNameTaken({
        takenName: wanted.name,
        scope: Memory.scopeOf(wanted.place),
        memoryId: holder.id,
        version: holder.version,
      });
    }
    const { name, description, type, body, origin, place, pinned } = wanted;
    yield* commit(owner, `Restore version ${version} of ${name}`, webApp, [
      {
        id,
        version: latest.version + 1,
        state: { name, description, type, body, origin, place, pinned, deleted: false },
        action: "restored",
      },
    ]);
    const [restored] = yield* store.find(owner, [id]);
    return restored ?? (yield* new Memory.MemoryNotFound({ memoryId: id }));
  }, transactions.run);

  const batches = Effect.fn("Memories.batches")(function* (owner: Owner) {
    return yield* store.batches(owner, latestBatches);
  });

  const undo = Effect.fn("Memories.undo")(function* (owner: Owner, batchId: Memory.BatchId) {
    yield* store.lock(owner);
    const changes = yield* store.changesOf(owner, batchId);
    const [first] = changes;
    if (first === undefined) {
      return yield* new Memory.BatchNotFound({ batchId });
    }
    const isUsable = yield* usablePlaces(owner);
    const names = new Map(
      (yield* store.list(owner, null)).map((memory) => [placed(memory.place, memory.name), memory.id] as const),
    );

    const writes: Array<Planned> = [];
    const restored: Array<string> = [];
    const skipped: Array<string> = [];
    for (const change of changes.toSorted(Order.mapInput(Order.Number, phase))) {
      const state = target(change);
      const holder = Option.match(state, {
        onNone: () => undefined,
        onSome: ({ place, name, deleted }) => (deleted ? undefined : names.get(placed(place, name))),
      });
      if (
        Option.isNone(state) ||
        change.version !== change.current ||
        !isUsable(state.value.place) ||
        (holder !== undefined && holder !== change.memoryId)
      ) {
        skipped.push(change.after.name);
        continue;
      }
      if (!change.after.deleted) {
        names.delete(placed(change.after.place, change.after.name));
      }
      if (!state.value.deleted) {
        names.set(placed(state.value.place, state.value.name), change.memoryId);
      }
      writes.push({
        id: change.memoryId,
        version: change.current + 1,
        state: state.value,
        action: state.value.deleted ? "deleted" : "restored",
      });
      restored.push(state.value.name);
    }
    if (writes.length > 0) {
      yield* commit(owner, `Undo: ${first.message}`, webApp, writes);
    }
    return { restored, skipped };
  }, transactions.run);

  const catalog = Effect.fn("Memories.catalog")(function* (owner: Owner, session: MemoryPlaces.Session, limit: number) {
    const here = yield* locate(owner, session);
    return MemoryCatalog.render(yield* store.list(owner, MemoryPlaces.reachable(here)), limit);
  });

  return Memories.of({
    search,
    read,
    asks,
    apply,
    versions,
    restore,
    batches,
    undo,
    locate,
    catalog,
    usable,
  });
});

export const MemoriesLive: Layer.Layer<
  Memories,
  never,
  MemoryStore | ClientStore | ContextStore | Transactions.Transactions
> = Layer.effect(Memories, makeMemories()).pipe(Layer.provide(SecureRandom.layerWebCrypto));
