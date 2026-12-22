/**
 * People's memories (`memories`), every version of each (`memory_versions`) and the batches that made them
 * (`memory_batches`). Queries only: which memories a session reaches and what a change means is `Memories`.
 */
import * as Memory from "@agx-hub/domain/Memory";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Database from "../Database.ts";

/** Whose memories: a person's in an organization. Every query is bound to one. */
export interface Owner {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
}

/** What a version of a memory holds. */
export const State = Schema.Struct({
  ...Memory.Content.fields,
  place: Memory.Place,
  pinned: Schema.Boolean,
  deleted: Schema.Boolean,
});
export type State = typeof State.Type;

/** What a search looks for: `places` limits it to memories of those (`null`: every one of the person's). */
export interface Search {
  readonly owner: Owner;
  readonly places: ReadonlyArray<Memory.Place> | null;
  /** Words to rank by; a memory with none of them is left out. Empty finds nothing. */
  readonly words: ReadonlyArray<string>;
}

/** A version to write: the memory's row as it is from now on, and the entry in its history. */
export interface Write {
  readonly owner: Owner;
  readonly id: Memory.MemoryId;
  readonly version: number;
  readonly state: State;
  readonly batchId: Memory.BatchId;
  readonly action: Memory.Action;
  readonly at: DateTime.Utc;
}

export interface NewBatch {
  readonly id: Memory.BatchId;
  readonly owner: Owner;
  readonly message: string;
  readonly source: Memory.Source;
  readonly at: DateTime.Utc;
}

/** One entry of a batch, with what undoing it needs. */
export interface Changed {
  readonly memoryId: Memory.MemoryId;
  readonly version: number;
  /** The memory's version now; the batch's change is its last one when equal. */
  readonly current: number;
  /** The version before the batch's; `None` when it created the memory, or that version is no longer kept. */
  readonly before: Option.Option<State>;
  readonly after: State;
  readonly action: Memory.Action;
  /** The batch's message. */
  readonly message: string;
}

type Failure = Database.DatabaseError;

export class MemoryStore extends Context.Service<
  MemoryStore,
  {
    /** Makes the surrounding transaction the only one changing the person's memories until it ends. */
    readonly lock: (owner: Owner) => Effect.Effect<void, Failure>;
    /** The person's memories in any of `places`, or all of them (`null`), by name. */
    readonly list: (
      owner: Owner,
      places: ReadonlyArray<Memory.Place> | null,
    ) => Effect.Effect<ReadonlyArray<Memory.Memory>, Failure>;
    /** The memories with any of the words, in any English form, then those with a similar one in name or description. */
    readonly search: (search: Search) => Effect.Effect<ReadonlyArray<Memory.Memory>, Failure>;
    /** Those of the memories that exist and are not deleted. */
    readonly find: (
      owner: Owner,
      ids: ReadonlyArray<Memory.MemoryId>,
    ) => Effect.Effect<ReadonlyArray<Memory.Memory>, Failure>;
    readonly count: (owner: Owner) => Effect.Effect<number, Failure>;
    /** How many memories, of anyone in the organization, are kept for a named context. */
    readonly countInContext: (
      organizationId: Session.OrganizationId,
      contextId: NamedContext.ContextId,
    ) => Effect.Effect<number, Failure>;
    readonly touch: (
      owner: Owner,
      ids: ReadonlyArray<Memory.MemoryId>,
      at: DateTime.Utc,
    ) => Effect.Effect<void, Failure>;
    readonly insertBatch: (batch: NewBatch) => Effect.Effect<void, Failure>;
    /** Inserts the memory (version 1) or replaces its row, and records the version. */
    readonly write: (write: Write) => Effect.Effect<void, Failure>;
    /** A memory's versions, newest first; also a deleted one's. */
    readonly versions: (
      owner: Owner,
      id: Memory.MemoryId,
    ) => Effect.Effect<ReadonlyArray<Memory.MemoryVersion>, Failure>;
    /** The person's latest batches, newest first. */
    readonly batches: (owner: Owner, limit: number) => Effect.Effect<ReadonlyArray<Memory.Batch>, Failure>;
    readonly changesOf: (owner: Owner, batchId: Memory.BatchId) => Effect.Effect<ReadonlyArray<Changed>, Failure>;
    readonly deleteOwnedBy: (owner: Owner) => Effect.Effect<void, Failure>;
    /** Deletes the memories of people no longer in the organization; answers how many. */
    readonly deleteDeparted: Effect.Effect<number, Failure>;
    /**
     * Deletes memories deleted before `before`, versions replaced before it, and batches left without a version;
     * answers how many memories and versions.
     */
    readonly deleteBefore: (before: Date) => Effect.Effect<number, Failure>;
  }
>()("@agx-hub/server/memory/MemoryStore") {}
