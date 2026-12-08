/**
 * The context each MCP connection set with `set_context` (where it works, and the context tags it sent), the harness
 * it said it is (its launcher's `x-agx-harness` header, else its MCP `clientInfo`), and the client name and version
 * its `clientInfo` gave.
 *
 * The endpoint is stateless (every request carries its own envelope; there is no MCP session to hang state on), so
 * the context is kept per what every request does carry: the credential, plus an optional client-chosen session name
 * in the `X-Agx-Session` header (`EventBus.ContextKey`). A harness with one credential per running agent needs nothing more; one that runs
 * several agents on the same credential (several sessions sharing an OAuth grant) names each with the header, or they
 * share a context. Rows live in the database, so any replica answers with the same context and it survives restarts.
 *
 * A launcher may also send the context in headers on every request (`fromHeaders`), so the first request already
 * selects by it. Those are not kept: a context set with `set_context` wins over them, and their tags join the kept ones.
 */
import { ContextTag, Harness, Resource, Selection } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Headers from "effect/http/Headers";
import * as EventBus from "./EventBus.ts";
import * as HarnessAuth from "./HarnessAuth.ts";
import type * as Database from "./Database.ts";
import * as RandomId from "./RandomId.ts";

/** The header a client names its session with, so connections sharing a credential keep separate contexts. */
export const sessionHeader = "x-agx-session";

/** A session name as sent: trimmed, 1 to 200 printable characters. */
const SessionName = Schema.Trimmed.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[\u0021-\u007e]+$/),
);
const decodeSessionName = Schema.decodeUnknownOption(SessionName);

/** Where a connection's context is kept: its credential, and the session it named, if any. */
export type Key = EventBus.ContextKey;

export const keyOf = (principal: HarnessAuth.Principal, headers: Headers.Headers): Key => {
  const session = Headers.get(headers, sessionHeader).pipe(Option.flatMap(decodeSessionName), Option.getOrNull);
  return HarnessAuth.HarnessCredential.match(principal.credential, {
    ApiToken: ({ tokenId }) => ({
      userId: principal.user.id,
      apiTokenId: tokenId,
      oauthClientId: null,
      machineId: null,
      session,
    }),
    // One OAuth client may hold grants for several machines of the user.
    OAuth: ({ clientId }) => ({
      userId: principal.user.id,
      apiTokenId: null,
      oauthClientId: clientId,
      machineId: principal.machine.id,
      session,
    }),
  });
};

/**
 * The headers in which a launcher such as agx sends the context of the launch, each value percent-encoded
 * (`encodeURIComponent`): the absolute working directory, the Git remote of the repository there, and context tags,
 * comma-separated.
 */
export const pathHeader = "x-agx-cwd";
export const gitRemoteHeader = "x-agx-git-remote";
export const tagsHeader = "x-agx-tags";

/**
 * The headers in which the launcher names the harness it started, as plain tokens: its built-in harness type
 * (`claude`, `codex`, `pi`, `opencode`, `acp`), and the name of the harness definition launched (`codex-lb`).
 */
export const harnessHeader = "x-agx-harness";
export const harnessNameHeader = "x-agx-harness-name";

/**
 * The header a launcher sends as `full` when it delivers agx hub's server instructions to the harness itself
 * (outside MCP's truncated `initialize.instructions` field), so agx hub serves every section in full without
 * deferring overflow into the `instructions` skill.
 */
export const instructionsHeader = "x-agx-instructions";

/** Whether the request asked for unbudgeted server instructions (`X-Agx-Instructions: full`). */
export const wantsFullInstructions = (headers: Headers.Headers): boolean =>
  Headers.get(headers, instructionsHeader).pipe(Option.exists((value) => value.trim() === "full"));

/**
 * What a request's headers say of its context, its context tags without those under agx hub's own keys, the harness the
 * launcher started and the name of its definition.
 */
export interface FromHeaders {
  readonly context: Selection.Context;
  readonly tags: ReadonlyArray<ContextTag.ContextTag>;
  readonly harness: Harness.HarnessName | null;
  readonly harnessName: Harness.HarnessName | null;
}

const decodeHarnessName = Schema.decodeUnknownOption(Harness.HarnessName);

const decodeComponent = Option.liftThrowable(decodeURIComponent);
const decodePath = Schema.decodeUnknownOption(Selection.Context.cases.Path.fields.path);
const decodeGitRemote = Schema.decodeUnknownOption(Selection.Context.cases.GitRemote.fields.gitRemote);
const isAbsolute = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/**
 * The context a request's headers carry (`pathHeader`, `gitRemoteHeader`, `tagsHeader`, `harnessHeader`,
 * `harnessNameHeader`). Client-asserted, like `set_context` and `clientInfo`; a malformed value (not percent-encoded,
 * a relative path, a tag that is not one, a harness that is not a lowercase slug) is ignored.
 */
export const fromHeaders = (headers: Headers.Headers): FromHeaders => {
  const value = (name: string) =>
    Headers.get(headers, name).pipe(
      Option.flatMap(decodeComponent),
      Option.map((decoded) => decoded.trim()),
    );
  const path = value(pathHeader).pipe(Option.filter(isAbsolute), Option.flatMap(decodePath), Option.getOrUndefined);
  const gitRemote = value(gitRemoteHeader).pipe(Option.flatMap(decodeGitRemote), Option.getOrUndefined);
  const context = Selection.contextOf(path, gitRemote);
  const tags = Headers.get(headers, tagsHeader).pipe(
    Option.map((list) =>
      list.split(",").flatMap((part) =>
        decodeComponent(part).pipe(
          Option.map((tag) => [tag.trim()]),
          Option.getOrElse(() => []),
        ),
      ),
    ),
    Option.getOrElse((): ReadonlyArray<string> => []),
  );
  const token = (name: string) => Headers.get(headers, name).pipe(Option.flatMap(decodeHarnessName), Option.getOrNull);
  const launched = token(harnessHeader);
  return {
    context,
    tags: ContextTag.union(ContextTag.withoutReserved(tags)),
    // agx's one harness type agx hub knows by another name
    harness: launched === "claude" ? "claude-code" : launched,
    harnessName: token(harnessNameHeader),
  };
};

const ContextJson = Schema.fromJsonString(Selection.Context);
const TagsJson = Schema.fromJsonString(ContextTag.ContextTags);

/**
 * What the user granted one session, kept with its context and gone with it: resources (an MCP server with one
 * connection) turned on from on request, until `expiresAt` (`null`: for the session), and `ask` tools of a server
 * allowed without asking again. Every resource granted counts, whatever the grant's kind: a server opened on request
 * stays reachable through `call_tool` for the session, as a harness may not list tools again mid-session.
 */
export const Grants = Schema.Struct({
  resources: Schema.Array(
    Schema.Struct({
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
      expiresAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    }),
  ),
  tools: Schema.Array(Schema.Struct({ resourceId: Resource.ResourceId, tool: Schema.String })),
});
export interface Grants extends Schema.Schema.Type<typeof Grants> {}

export const noGrants: Grants = { resources: [], tools: [] };
const GrantsJson = Schema.fromJsonString(Grants);

/** The name and version an MCP client gave in its `clientInfo`, as the audit log keeps them. */
export interface ClientInfo {
  readonly name: string;
  readonly version: string | null;
}

/**
 * What is kept under a key: the context (`None` until one is set), the context tags the client set, the harness it
 * said it is and the `clientInfo` it gave.
 */
export interface Kept {
  readonly context: Selection.Context;
  readonly tags: ReadonlyArray<ContextTag.ContextTag>;
  readonly harness: Harness.HarnessName | null;
  readonly client: ClientInfo | null;
  readonly grants: Grants;
}

/** What `set_context` changes: what is given is replaced. */
export interface Change {
  readonly context?: Selection.Context | undefined;
  readonly tags?: ReadonlyArray<ContextTag.ContextTag> | undefined;
}

/** The ID of a kept context's row, which approvals of its session refer to. */
export const ContextId = Schema.String.pipe(Schema.brand("ContextId"));
export type ContextId = typeof ContextId.Type;

export class McpContexts extends Context.Service<
  McpContexts,
  {
    readonly get: (key: Key) => Effect.Effect<Kept, Database.Failure>;
    readonly set: (key: Key, change: Change) => Effect.Effect<Kept, Database.Failure>;
    /** Keeps the harness and `clientInfo` a connection said it is, replacing those kept. */
    readonly setClient: (
      key: Key,
      harness: Harness.HarnessName | null,
      client: ClientInfo | null,
    ) => Effect.Effect<void, Database.Failure>;
    /** The ID of the row kept under `key`, made (with no context) if there is none yet. */
    readonly ensure: (key: Key) => Effect.Effect<ContextId, Database.Failure>;
    /** The key of a kept row; `None` when it went with its credential. */
    readonly keyOfId: (id: ContextId) => Effect.Effect<Option.Option<Key>, Database.Failure>;
    /** Adds grants to the session under `key`. */
    readonly grant: (key: Key, grants: Grants) => Effect.Effect<void, Database.Failure>;
  }
>()("@agx-hub/server/McpContexts") {}

/** The columns a write sets besides the key: JSON as text. */
interface Columns {
  readonly context?: string;
  readonly tags?: string;
  readonly harness?: string | null;
  readonly client_name?: string | null;
  readonly client_version?: string | null;
}

/** The columns a key is kept under, in the order of `mcp_contexts_credential_session`. */
const KeyRow = Schema.Struct({
  user_id: Schema.String,
  api_token_id: Schema.NullOr(Schema.String),
  oauth_client_id: Schema.NullOr(Schema.String),
  machine_id: Schema.NullOr(Schema.String),
  session: Schema.NullOr(Schema.String),
});

export const make = Effect.fn("McpContexts.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const matches = (key: Key) => sql`
    user_id = ${key.userId} AND api_token_id IS NOT DISTINCT FROM ${key.apiTokenId}
    AND oauth_client_id IS NOT DISTINCT FROM ${key.oauthClientId} AND machine_id IS NOT DISTINCT FROM ${key.machineId}
    AND session IS NOT DISTINCT FROM ${key.session}
  `;

  const none = Schema.encodeEffect(ContextJson)(Selection.Context.cases.None.make({}));

  /** Inserts the row of `key` with `columns` set, or updates them on the row there is. */
  const upsert = Effect.fn("McpContexts.upsert")(function* (key: Key, columns: Columns) {
    const id = yield* RandomId.make("ctx_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const row = {
      id,
      user_id: key.userId,
      credential: key.apiTokenId === null ? "oauth" : "api_token",
      api_token_id: key.apiTokenId,
      oauth_client_id: key.oauthClientId,
      machine_id: key.machineId,
      session: key.session,
      context: yield* none,
      ...columns,
    };
    const names = Object.keys(columns);
    const rows = yield* sql<{ id: string }>`
      INSERT INTO mcp_contexts ${sql.insert(row)}
      ON CONFLICT (api_token_id, oauth_client_id, machine_id, user_id, session) DO UPDATE
      SET ${names.length === 0 ? sql`id = mcp_contexts.id` : sql.csv(names.map((name) => sql`${sql(name)} = excluded.${sql(name)}`))}
      RETURNING id
    `;
    const found = rows[0];
    if (found === undefined) {
      return yield* Effect.die("A context upsert answered no row");
    }
    return yield* Schema.decodeEffect(ContextId)(found.id);
  });

  const find = SqlSchema.findOneOption({
    Request: EventBus.ContextKey,
    Result: Schema.Struct({
      context: Selection.Context,
      tags: Schema.Array(ContextTag.ContextTag),
      harness: Schema.NullOr(Harness.HarnessName),
      client_name: Schema.NullOr(Schema.String),
      client_version: Schema.NullOr(Schema.String),
      grants: Grants,
    }),
    execute: (key) => sql`
      SELECT context, tags, harness, client_name, client_version, grants FROM mcp_contexts WHERE ${matches(key)}
    `,
  });

  const get = Effect.fn("McpContexts.get")(function* (key: Key) {
    const found = yield* find(key);
    return Option.match(found, {
      onNone: (): Kept => ({
        context: Selection.Context.cases.None.make({}),
        tags: [],
        harness: null,
        client: null,
        grants: noGrants,
      }),
      onSome: ({ client_name: name, client_version: version, ...row }): Kept => ({
        ...row,
        client: name === null ? null : { name, version },
      }),
    });
  });

  const setClient = Effect.fn("McpContexts.setClient")(function* (
    key: Key,
    harness: Harness.HarnessName | null,
    client: ClientInfo | null,
  ) {
    yield* upsert(key, { harness, client_name: client?.name ?? null, client_version: client?.version ?? null });
  });

  const set = Effect.fn("McpContexts.set")(function* (key: Key, change: Change) {
    const current = yield* get(key);
    const context = change.context ?? current.context;
    const tags = change.tags === undefined ? current.tags : ContextTag.union(change.tags);
    yield* upsert(key, {
      context: yield* Schema.encodeEffect(ContextJson)(context),
      tags: yield* Schema.encodeEffect(TagsJson)(tags),
    });
    return { ...current, context, tags };
  });

  const ensure = (key: Key) => upsert(key, {});

  const findKey = SqlSchema.findOneOption({
    Request: ContextId,
    Result: KeyRow,
    execute: (id) =>
      sql`SELECT user_id, api_token_id, oauth_client_id, machine_id, session FROM mcp_contexts WHERE id = ${id}`,
  });

  const keyOfId = Effect.fn("McpContexts.keyOfId")(function* (id: ContextId) {
    return Option.map(yield* findKey(id), (row): Key => ({
      userId: row.user_id,
      apiTokenId: row.api_token_id,
      oauthClientId: row.oauth_client_id,
      machineId: row.machine_id,
      session: row.session,
    }));
  });

  const grant = Effect.fn("McpContexts.grant")(function* (key: Key, grants: Grants) {
    const id = yield* ensure(key);
    const added = yield* Schema.encodeEffect(GrantsJson)(grants);
    yield* sql`
      UPDATE mcp_contexts SET grants = jsonb_build_object(
        'resources', (
          SELECT coalesce(jsonb_agg(DISTINCT entry), '[]'::jsonb)
          FROM jsonb_array_elements((grants -> 'resources') || (${added}::jsonb -> 'resources')) entry
        ),
        'tools', (
          SELECT coalesce(jsonb_agg(DISTINCT entry), '[]'::jsonb)
          FROM jsonb_array_elements((grants -> 'tools') || (${added}::jsonb -> 'tools')) entry
        )
      )
      WHERE id = ${id}
    `;
  });

  return McpContexts.of({ get, set, setClient, ensure, keyOfId, grant });
});

export const layer: Layer.Layer<McpContexts, never, SqlClient.SqlClient> = Layer.effect(McpContexts, make()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
