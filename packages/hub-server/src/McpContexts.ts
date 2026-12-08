/**
 * The context each MCP connection set with `set_context` (where it works, and the context tags it sent), the harness
 * it said it is (its launcher's `x-agx-harness` header, else its MCP `clientInfo`), and the client name and version
 * its `clientInfo` gave.
 *
 * The endpoint is stateless (every request carries its own envelope; there is no MCP session to hang state on), so
 * the context is keyed by what every request does carry: the credential, plus an optional client-chosen session name
 * in the `X-Agx-Session` header. A harness with one credential per running agent needs nothing more; one that runs
 * several agents on the same credential (several sessions sharing an OAuth grant) names each with the header, or they
 * share a context. Rows live in the database, so any replica answers with the same context and it survives restarts.
 *
 * A launcher may also send the context in headers on every request (`fromHeaders`), so the first request already
 * selects by it. Those are not kept: a context set with `set_context` wins over them, and their tags join the kept ones.
 */
import { ContextTag, Harness, Resource, Selection } from "@agx-hub/domain";
import type { Session } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Headers from "effect/http/Headers";
import * as ContextKeys from "./ContextKeys.ts";
import * as HarnessAuth from "./HarnessAuth.ts";
import type * as Database from "./Database.ts";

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
export interface Key {
  readonly key: string;
  readonly session: string | null;
}

export const keyOf = (principal: HarnessAuth.Principal, headers: Headers.Headers): Key => {
  const credential = HarnessAuth.HarnessCredential.match(principal.credential, {
    ApiToken: ({ tokenId }) => ContextKeys.tokenKey(tokenId),
    // One OAuth client may hold grants for several machines of the user.
    OAuth: ({ clientId }) => ContextKeys.oauthKey(principal.user.id, clientId, principal.machine.id),
  });
  const session = Headers.get(headers, sessionHeader).pipe(Option.flatMap(decodeSessionName), Option.getOrNull);
  return { key: ContextKeys.withSession(credential, session), session };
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

export class McpContexts extends Context.Service<
  McpContexts,
  {
    readonly get: (key: Key) => Effect.Effect<Kept, Database.Failure>;
    readonly set: (key: Key, userId: Session.UserId, change: Change) => Effect.Effect<Kept, Database.Failure>;
    /** Keeps the harness and `clientInfo` a connection said it is, replacing those kept. */
    readonly setClient: (
      key: Key,
      userId: Session.UserId,
      harness: Harness.HarnessName | null,
      client: ClientInfo | null,
    ) => Effect.Effect<void, Database.Failure>;
    /** Adds grants to the session under `key` (by its stored key, as an access request keeps it). */
    readonly grant: (key: string, userId: Session.UserId, grants: Grants) => Effect.Effect<void, Database.Failure>;
  }
>()("@agx-hub/server/McpContexts") {}

export const make = Effect.fn("McpContexts.make")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const find = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      context: Selection.Context,
      tags: Schema.Array(ContextTag.ContextTag),
      harness: Schema.NullOr(Harness.HarnessName),
      client_name: Schema.NullOr(Schema.String),
      client_version: Schema.NullOr(Schema.String),
      grants: Grants,
    }),
    execute: (key) => sql`
      SELECT context, tags, harness, client_name, client_version, grants FROM mcp_contexts WHERE key = ${key}
    `,
  });

  const get = Effect.fn("McpContexts.get")(function* (key: Key) {
    const found = yield* find(key.key);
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
    userId: Session.UserId,
    harness: Harness.HarnessName | null,
    client: ClientInfo | null,
  ) {
    const none = yield* Schema.encodeEffect(ContextJson)(Selection.Context.cases.None.make({}));
    yield* sql`
      INSERT INTO mcp_contexts (key, user_id, context, harness, client_name, client_version)
      VALUES (${key.key}, ${userId}, ${none}::jsonb, ${harness}, ${client?.name ?? null}, ${client?.version ?? null})
      ON CONFLICT (key) DO UPDATE SET harness = excluded.harness, client_name = excluded.client_name,
                                      client_version = excluded.client_version, user_id = excluded.user_id
    `;
  });

  const set = Effect.fn("McpContexts.set")(function* (key: Key, userId: Session.UserId, change: Change) {
    const current = yield* get(key);
    const context = change.context ?? current.context;
    const tags = change.tags === undefined ? current.tags : ContextTag.union(change.tags);
    const contextJson = yield* Schema.encodeEffect(ContextJson)(context);
    const tagsJson = yield* Schema.encodeEffect(TagsJson)(tags);
    yield* sql`
      INSERT INTO mcp_contexts (key, user_id, context, tags)
      VALUES (${key.key}, ${userId}, ${contextJson}::jsonb, ${tagsJson}::jsonb)
      ON CONFLICT (key) DO UPDATE
      SET context = excluded.context, tags = excluded.tags, user_id = excluded.user_id
    `;
    return { ...current, context, tags };
  });

  const grant = Effect.fn("McpContexts.grant")(function* (key: string, userId: Session.UserId, grants: Grants) {
    const none = yield* Schema.encodeEffect(ContextJson)(Selection.Context.cases.None.make({}));
    const added = yield* Schema.encodeEffect(GrantsJson)(grants);
    yield* sql`
      INSERT INTO mcp_contexts (key, user_id, context, grants) VALUES (${key}, ${userId}, ${none}::jsonb, ${added}::jsonb)
      ON CONFLICT (key) DO UPDATE SET grants = jsonb_build_object(
        'resources', (
          SELECT coalesce(jsonb_agg(DISTINCT entry), '[]'::jsonb)
          FROM jsonb_array_elements((mcp_contexts.grants -> 'resources') || (excluded.grants -> 'resources')) entry
        ),
        'tools', (
          SELECT coalesce(jsonb_agg(DISTINCT entry), '[]'::jsonb)
          FROM jsonb_array_elements((mcp_contexts.grants -> 'tools') || (excluded.grants -> 'tools')) entry
        )
      )
    `;
  });

  return McpContexts.of({ get, set, setClient, grant });
});

export const layer: Layer.Layer<McpContexts, never, SqlClient.SqlClient> = Layer.effect(McpContexts, make());
