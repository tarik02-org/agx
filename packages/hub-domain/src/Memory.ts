/**
 * What agents learn and keep between sessions: a person's memories, each a short Markdown note that applies somewhere
 * (`Place`). Private to the person; no owner or admin reads another's.
 */
import * as Schema from "effect/Schema";
import * as Client from "./Client.ts";
import * as NamedContext from "./NamedContext.ts";
import * as Selection from "./Selection.ts";

export const MemoryId = Schema.String.check(Schema.isPattern(/^mem_[A-Za-z0-9_-]+$/)).pipe(Schema.brand("MemoryId"));
export type MemoryId = typeof MemoryId.Type;

export const BatchId = Schema.String.check(Schema.isPattern(/^mba_[A-Za-z0-9_-]+$/)).pipe(Schema.brand("BatchId"));
export type BatchId = typeof BatchId.Type;

/** How far a memory reaches, from the narrowest: the order results and the catalog list memories in. */
export const Scope = Schema.Literals(["project", "repo", "context", "machine", "global"]);
export type Scope = typeof Scope.Type;
export const scopes: ReadonlyArray<Scope> = ["project", "repo", "context", "machine", "global"];

/**
 * Where a memory applies: everywhere, on one client, wherever a named context matches, in a Git repository (its
 * remote as `host/owner/repo`) on any client, or in a directory of one client and everything below it.
 */
export const Place = Schema.TaggedUnion({
  Global: {},
  Machine: { clientId: Client.ClientId },
  Context: { contextId: NamedContext.ContextId },
  Repo: { gitRemote: Selection.Context.cases.GitRemote.fields.gitRemote },
  Project: { clientId: Client.ClientId, path: Selection.Context.cases.Path.fields.path },
});
export type Place = typeof Place.Type;

const scopeNames: Readonly<Record<Place["_tag"], Scope>> = {
  Global: "global",
  Machine: "machine",
  Context: "context",
  Repo: "repo",
  Project: "project",
};

export const scopeOf = (place: { readonly _tag: Place["_tag"] }): Scope => scopeNames[place._tag];

/** The client a place is on; global and repository memories are on none. */
export const clientOf = (place: Place): Client.ClientId | null =>
  Place.match(place, {
    Global: () => null,
    Machine: ({ clientId }) => clientId,
    Context: () => null,
    Repo: () => null,
    Project: ({ clientId }) => clientId,
  });

export const Type = Schema.Literals(["user", "feedback", "project", "reference"]);
export type Type = typeof Type.Type;

export const Name = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: "Use lowercase letters and digits in words joined by single hyphens",
  }),
  Schema.isMaxLength(64),
);

/** One line, as it is the memory's line in the catalog. */
export const Description = Schema.Trimmed.check(
  Schema.isPattern(/^[^\r\n]+$/, { message: "Use one line of text" }),
  Schema.isMaxLength(150),
);

export const Body = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8000));

/**
 * Why a memory was kept, as whoever wrote it gives it: the person's own words where they said it, else what was observed.
 */
export const Origin = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1000));

/** Grows by one with every change; a change names the version it was made from. */
export const Version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const Content = Schema.Struct({
  name: Name,
  description: Description,
  type: Type,
  body: Body,
  origin: Schema.NullOr(Origin),
});
export type Content = typeof Content.Type;

/** What made a change: a harness on a client (its name at the time), or the person in the web app (all `null`). */
export const Source = Schema.Struct({
  clientName: Schema.NullOr(Schema.String),
  harness: Schema.NullOr(Schema.String),
  /** The repository the session worked in. */
  gitRemote: Schema.NullOr(Schema.String),
});
export type Source = typeof Source.Type;

export const Memory = Schema.Struct({
  id: MemoryId,
  ...Content.fields,
  place: Place,
  /** Stays in the catalog; only the web app sets it. */
  pinned: Schema.Boolean,
  version: Version,
  createdAt: Schema.DateTimeUtcFromString,
  changedAt: Schema.DateTimeUtcFromString,
  /** What made the last change. */
  source: Source,
  lastReadAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  readCount: Schema.Int,
});
export type Memory = typeof Memory.Type;

export const CreateMemory = Schema.Struct({
  ...Content.fields,
  place: Place,
  pinned: Schema.optionalKey(Schema.Boolean),
});
export type CreateMemory = typeof CreateMemory.Type;

/** A memory's new state; another place moves it. */
export const UpdateMemory = Schema.Struct({
  version: Version,
  ...Content.fields,
  place: Place,
  pinned: Schema.Boolean,
});
export type UpdateMemory = typeof UpdateMemory.Type;

/** One version of a memory, newest first in its history. */
export const MemoryVersion = Schema.Struct({
  version: Version,
  ...Content.fields,
  place: Place,
  pinned: Schema.Boolean,
  /** Whether the change deleted the memory (or merged it into another). */
  deleted: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  source: Source,
});
export type MemoryVersion = typeof MemoryVersion.Type;

/** What a batch did to one memory. */
export const Action = Schema.Literals(["created", "updated", "merged", "deleted", "restored"]);
export type Action = typeof Action.Type;

/** Changes made together, with why. */
export const Batch = Schema.Struct({
  id: BatchId,
  message: Schema.String,
  source: Source,
  createdAt: Schema.DateTimeUtcFromString,
  changes: Schema.Array(
    Schema.Struct({
      memoryId: MemoryId,
      name: Schema.String,
      scope: Scope,
      action: Action,
      /** Whether the memory is still as the batch left it, so undoing the batch would restore it. */
      undoable: Schema.Boolean,
    }),
  ),
});
export type Batch = typeof Batch.Type;

/** What undoing a batch did: the memories it put back, and those left alone as they have changed since. */
export const Undone = Schema.Struct({
  restored: Schema.Array(Schema.String),
  skipped: Schema.Array(Schema.String),
});
export type Undone = typeof Undone.Type;

/** The catalog a session on this client in this context would get. */
export const CatalogRequest = Schema.Struct({ clientId: Client.ClientId, context: Selection.Context });
export type CatalogRequest = typeof CatalogRequest.Type;
export const Catalog = Schema.Struct({ text: Schema.String });

/** How many memories a person may have. */
export const maxMemories = 1000;

export class MemoryNotFound extends Schema.TaggedError<MemoryNotFound>()(
  "MemoryNotFound",
  { memoryId: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `There is no memory ${this.memoryId} you can reach from here`;
  }
}

export class MemoryNameTaken extends Schema.TaggedError<MemoryNameTaken>()(
  "MemoryNameTaken",
  { takenName: Schema.String, scope: Scope, memoryId: MemoryId, version: Version },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `There is a ${this.scope} memory named ${this.takenName} already (${this.memoryId}, version ${this.version}): read it and update it, or use another name`;
  }
}

/** Memories changed since the versions a change names, so nothing was applied. */
export class MemoryStale extends Schema.TaggedError<MemoryStale>()(
  "MemoryStale",
  { memories: Schema.Array(Schema.Struct({ id: MemoryId, name: Schema.String, version: Version })) },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    const list = this.memories.map(({ id, name, version }) => `${name} (${id}) is at version ${version}`).join("; ");
    return `Changed since you read them, so nothing was applied: ${list}. Read them again first`;
  }
}

export class MemoryInvalid extends Schema.TaggedError<MemoryInvalid>()(
  "MemoryInvalid",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class BatchNotFound extends Schema.TaggedError<BatchNotFound>()(
  "BatchNotFound",
  { batchId: Schema.String },
  { httpApiStatus: 404 },
) {}
