/**
 * The contexts MCP sessions keep (`mcp_contexts`), one row per key (`McpContexts.Key`): the context, its tags, the
 * harness and agent the session said it is, and what the user granted it.
 */
import type * as ContextSignal from "@agx-hub/domain/ContextSignal";
import type * as Harness from "@agx-hub/domain/Harness";
import type * as Selection from "@agx-hub/domain/Selection";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";
import type * as McpContexts from "./McpContexts.ts";

/** What a write sets besides the key; what is left out keeps its value on a row there is. */
export interface Columns {
  readonly context?: Selection.Context;
  readonly signals?: ReadonlyArray<ContextSignal.ContextSignal>;
  readonly harness?: Harness.HarnessName | null;
  readonly agent?: McpContexts.AgentInfo | null;
}

/** An upsert of a key's row: `id` names the row when there is none yet. */
export interface Upsert {
  readonly id: string;
  readonly key: McpContexts.Key;
  readonly columns: Columns;
}

/** The OAuth contexts of a user's client: every OAuth client's, or `oauthClientId`'s. */
export interface OAuthContexts {
  readonly userId: string;
  readonly clientId: string;
  readonly oauthClientId?: string | undefined;
}

export class McpContextStore extends Context.Service<
  McpContextStore,
  {
    /** What is kept under the key, if anything is. */
    readonly find: (key: McpContexts.Key) => Effect.Effect<Option.Option<McpContexts.Kept>, Database.DatabaseError>;
    /** The ID of the row kept under `key`, if one exists (without inserting one). */
    readonly findId: (
      key: McpContexts.Key,
    ) => Effect.Effect<Option.Option<McpContexts.ContextId>, Database.DatabaseError>;
    /** Inserts the row of the key with the columns set, or updates them on the row there is; answers its ID. */
    readonly upsert: (upsert: Upsert) => Effect.Effect<McpContexts.ContextId, Database.DatabaseError>;
    /** The key a row is kept under. */
    readonly findKey: (
      id: McpContexts.ContextId,
    ) => Effect.Effect<Option.Option<McpContexts.Key>, Database.DatabaseError>;
    /** Adds grants to the row's, each once. */
    readonly addGrants: (
      id: McpContexts.ContextId,
      grants: McpContexts.Grants,
    ) => Effect.Effect<void, Database.DatabaseError>;
    /** Deletes the contexts of OAuth sessions of a user's client. */
    readonly deleteOAuth: (contexts: OAuthContexts) => Effect.Effect<void, Database.DatabaseError>;
    /** Deletes the contexts of OAuth grants nothing authenticates any more; answers how many. */
    readonly deleteUnauthenticated: Effect.Effect<number, Database.DatabaseError>;
    /** The request signals and harness of every context of the users. */
    readonly signalsOf: (
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly signals: ReadonlyArray<string>; readonly harness: string | null }>,
      Database.DatabaseError
    >;
  }
>()("@agx-hub/server/McpContextStore") {}
