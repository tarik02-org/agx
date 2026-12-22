/**
 * A person's memories (`Memory`): reading them from a session or the web app, and changing them in batches that apply
 * whole or not at all, each kept in history so it can be undone.
 */
import type * as Memory from "@agx-hub/domain/Memory";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Database from "../Database.ts";
import type * as MemoryPlaces from "./MemoryPlaces.ts";
import type * as MemoryStore from "./MemoryStore.ts";

/** A memory as a change found it. */
export interface Ref {
  readonly id: Memory.MemoryId;
  readonly version: number;
}

/** New content for a memory; what is absent or `undefined` stays. */
export type Patch = { readonly [K in keyof Memory.Content]?: Memory.Content[K] | undefined };

/** One change of a batch. */
export type Change = Data.TaggedEnum<{
  Create: { readonly content: Memory.Content; readonly place: Memory.Place; readonly pinned: boolean };
  /** What is left out stays; another place moves the memory. */
  Update: {
    readonly ref: Ref;
    readonly content: Patch;
    readonly place?: Memory.Place | undefined;
    readonly pinned?: boolean | undefined;
  };
  /** The first memory becomes `content` (in `place`, when given); the others are deleted. */
  Merge: {
    readonly refs: ReadonlyArray<Ref>;
    readonly content: Memory.Content;
    readonly place?: Memory.Place | undefined;
  };
  Delete: { readonly ref: Ref };
}>;
export const Change = Data.taggedEnum<Change>();

/** Whose memories, and which of them: those of `places`, or every one (`null`). */
export interface Reach {
  readonly owner: MemoryStore.Owner;
  readonly places: ReadonlyArray<Memory.Place> | null;
}

export interface Batch extends Reach {
  readonly message: string;
  readonly source: Memory.Source;
  readonly changes: ReadonlyArray<Change>;
}

/** What a batch did to one memory. */
export interface Applied {
  readonly id: Memory.MemoryId;
  readonly version: number;
  readonly name: string;
  readonly scope: Memory.Scope;
  readonly action: Memory.Action;
}

/** Why a batch does not apply: nothing of it did. */
export type Refusal = Memory.MemoryNotFound | Memory.MemoryNameTaken | Memory.MemoryStale | Memory.MemoryInvalid;

type Failure = Database.DatabaseError;

export class Memories extends Context.Service<
  Memories,
  {
    /** The memories in reach, in catalog order; with a query, those with any of its words, best match first. */
    readonly search: (reach: Reach, query: string | undefined) => Effect.Effect<ReadonlyArray<Memory.Memory>, Failure>;
    /** The memories with these IDs or names, in full; counts as reading them. Fails on an ID out of reach. */
    readonly read: (
      reach: Reach,
      wanted: { readonly ids: ReadonlyArray<Memory.MemoryId>; readonly names: ReadonlyArray<string> },
    ) => Effect.Effect<ReadonlyArray<Memory.Memory>, Memory.MemoryNotFound | Failure>;
    /**
     * What the person must allow before a batch applies, a line each: whatever touches a global memory, which every
     * session of theirs gets, and deletions. Fails as applying it would.
     */
    readonly asks: (batch: Batch) => Effect.Effect<ReadonlyArray<string>, Refusal | Failure>;
    readonly apply: (batch: Batch) => Effect.Effect<ReadonlyArray<Applied>, Refusal | Failure>;
    readonly versions: (
      owner: MemoryStore.Owner,
      id: Memory.MemoryId,
    ) => Effect.Effect<ReadonlyArray<Memory.MemoryVersion>, Memory.MemoryNotFound | Failure>;
    /** Makes an earlier version the memory's newest, also of a deleted memory. */
    readonly restore: (
      owner: MemoryStore.Owner,
      id: Memory.MemoryId,
      version: number,
    ) => Effect.Effect<Memory.Memory, Refusal | Failure>;
    readonly batches: (owner: MemoryStore.Owner) => Effect.Effect<ReadonlyArray<Memory.Batch>, Failure>;
    /** Puts back what a batch changed, except memories changed again since or whose name is taken or place gone. */
    readonly undo: (
      owner: MemoryStore.Owner,
      batchId: Memory.BatchId,
    ) => Effect.Effect<Memory.Undone, Memory.BatchNotFound | Failure>;
    /** Where a session is, with the person's own and the organization's named contexts that match it. */
    readonly locate: (
      owner: MemoryStore.Owner,
      session: MemoryPlaces.Session,
    ) => Effect.Effect<MemoryPlaces.Here, Failure>;
    /** The memory section of the server instructions here, at most `limit` long (`MemoryCatalog`). */
    readonly catalog: (
      owner: MemoryStore.Owner,
      session: MemoryPlaces.Session,
      limit: number,
    ) => Effect.Effect<string, Failure>;
    /** Whether the person may keep memories there: the client or named context is theirs, or the organization's. */
    readonly usable: (owner: MemoryStore.Owner, place: Memory.Place) => Effect.Effect<boolean, Failure>;
  }
>()("@agx-hub/server/memory/Memories") {}
