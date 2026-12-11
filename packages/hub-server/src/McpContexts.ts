/**
 * The context each MCP connection set with `hub_set_context` (where it works, and the context tags it sent), the harness
 * it said it is (its launcher's `x-agx-harness` header, else its MCP `clientInfo`), and the agent name and version
 * its `clientInfo` gave.
 *
 * The endpoint is stateless (every request carries its own envelope; there is no MCP session to hang state on), so
 * the context is kept per what every request does carry: the credential, plus the launch a launcher names in the
 * `X-Agx-Launch` header (`EventBus.ContextKey`). A harness with one credential per running agent needs nothing more;
 * several agents on the same credential (several launches sharing an OAuth grant) each send their launch, or they
 * share a context. Rows live in the database, so any replica answers with the same context and it survives restarts.
 *
 * A launcher may also send the context in headers on every request (`fromHeaders`), so the first request already
 * selects by it. Those are not kept: a context set with `hub_set_context` wins over them, and their tags join the kept ones.
 */
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Harness from "@agx-hub/domain/Harness";
import * as Resource from "@agx-hub/domain/Resource";
import * as Selection from "@agx-hub/domain/Selection";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import type * as EventBus from "./EventBus.ts";
import * as HarnessAuth from "./HarnessAuth.ts";
import type * as Database from "./Database.ts";

/**
 * The header a launcher names the launch with (agx's launch ID), so harnesses sharing a credential keep a context per
 * launch.
 */
export const launchHeader = "x-agx-launch";

/** A launch ID as sent: trimmed, 1 to 200 printable characters. */
const LaunchId = Schema.Trimmed.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[\u0021-\u007e]+$/),
);
const decodeLaunchId = Schema.decodeUnknownOption(LaunchId);

/** Where a session's context is kept: its client credential, and the launch its launcher named, if any. */
export type Key = EventBus.ContextKey;

export const keyOf = (principal: HarnessAuth.Principal, headers: Headers.Headers): Key => {
  const launch = Headers.get(headers, launchHeader).pipe(Option.flatMap(decodeLaunchId), Option.getOrNull);
  const base = { userId: principal.user.id, clientId: principal.client.id, launch };
  return HarnessAuth.HarnessCredential.match(principal.credential, {
    ApiToken: ({ tokenId }) => ({ ...base, apiTokenId: tokenId, oauthClientId: null }),
    // One OAuth client may hold grants for several clients of the user.
    OAuth: ({ oauthClientId }) => ({ ...base, apiTokenId: null, oauthClientId }),
  });
};

/**
 * The headers in which a launcher such as agx sends the context of the launch, each value percent-encoded
 * (`encodeURIComponent`): the absolute working directory, the Git remote of the repository there, and context tags,
 * comma-separated.
 */
export const pathHeader = "x-agx-cwd";
export const gitRemoteHeader = "x-agx-git-remote";
export const signalsHeader = "x-agx-signals";
/** Legacy header still accepted from older launchers alongside `signalsHeader`. */
export const legacyTagsHeader = "x-agx-tags";

/**
 * The headers in which the launcher names the harness it started, as plain tokens: its built-in harness type
 * as agx hub names it (`claude-code`, `codex`, `pi`, `opencode`, `acp`), and the harness definition launched (`codex-lb`).
 */
export const harnessHeader = "x-agx-harness";
export const harnessDefinitionHeader = "x-agx-harness-definition";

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
  readonly signals: ReadonlyArray<ContextSignal.ContextSignal>;
  readonly harness: Harness.HarnessName | null;
  readonly harnessDefinition: Harness.HarnessName | null;
}

const decodeHarnessName = Schema.decodeUnknownOption(Harness.HarnessName);

const decodeComponent = Option.liftThrowable(decodeURIComponent);
const decodePath = Schema.decodeUnknownOption(Selection.Context.cases.Path.fields.path);
const decodeGitRemote = Schema.decodeUnknownOption(Selection.Context.cases.GitRemote.fields.gitRemote);
const isAbsolute = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/**
 * The context a request's headers carry (`pathHeader`, `gitRemoteHeader`, `tagsHeader`, `harnessHeader`,
 * `harnessDefinitionHeader`). Client-asserted, like `hub_set_context` and `clientInfo`; a malformed value (not percent-encoded,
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
  const readList = (name: string) =>
    Headers.get(headers, name).pipe(
      Option.map((list) =>
        list.split(",").flatMap((part) =>
          decodeComponent(part).pipe(
            Option.map((signal) => [signal.trim()]),
            Option.getOrElse(() => []),
          ),
        ),
      ),
      Option.getOrElse((): ReadonlyArray<string> => []),
    );
  const rawSignals = [...readList(signalsHeader), ...readList(legacyTagsHeader)];
  const token = (name: string) => Headers.get(headers, name).pipe(Option.flatMap(decodeHarnessName), Option.getOrNull);
  const launched = token(harnessHeader);
  return {
    context,
    signals: ContextSignal.union(ContextSignal.withoutReserved(rawSignals)),
    harness: launched,
    harnessDefinition: token(harnessDefinitionHeader),
  };
};

/**
 * What the user granted one session, kept with its context and gone with it: resources (an MCP server with one
 * connection) turned on from on request, until `expiresAt` (`null`: for the session), and `ask` tools of a server
 * allowed without asking again. Every resource granted counts, whatever the grant's kind: a server opened on request
 * stays reachable through `hub_call_tool` for the session, as a harness may not list tools again mid-session.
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
export type Grants = typeof Grants.Type;

/** The name and version an agent gave in its MCP `clientInfo`, as the audit log keeps them. */
export interface AgentInfo {
  readonly name: string;
  readonly version: string | null;
}

/**
 * What is kept under a key: the context (`None` until one is set), the context tags the client set, the harness it
 * said it is and the `clientInfo` it gave.
 */
export interface Kept {
  readonly context: Selection.Context;
  readonly signals: ReadonlyArray<ContextSignal.ContextSignal>;
  readonly harness: Harness.HarnessName | null;
  readonly agent: AgentInfo | null;
  readonly grants: Grants;
}

/** What `hub_set_context` changes: what is given is replaced. */
export interface Change {
  readonly context?: Selection.Context | undefined;
  readonly signals?: ReadonlyArray<ContextSignal.ContextSignal> | undefined;
}

/** The ID of a kept context's row, which approvals of its session refer to. */
export const ContextId = Schema.String.pipe(Schema.brand("ContextId"));
export type ContextId = typeof ContextId.Type;

export class McpContexts extends Context.Service<
  McpContexts,
  {
    readonly get: (key: Key) => Effect.Effect<Kept, Database.DatabaseError>;
    readonly set: (key: Key, change: Change) => Effect.Effect<Kept, Database.DatabaseError>;
    /** Keeps the harness and `clientInfo` a session said it is, replacing those kept. */
    readonly setAgent: (
      key: Key,
      harness: Harness.HarnessName | null,
      agent: AgentInfo | null,
    ) => Effect.Effect<void, Database.DatabaseError>;
    /** The ID of the row kept under `key`, if one exists (without creating one). */
    readonly findId: (key: Key) => Effect.Effect<Option.Option<ContextId>, Database.DatabaseError>;
    /** The ID of the row kept under `key`, made (with no context) if there is none yet. */
    readonly ensure: (key: Key) => Effect.Effect<ContextId, Database.DatabaseError>;
    /** The key of a kept row; `None` when it went with its credential. */
    readonly keyOfId: (id: ContextId) => Effect.Effect<Option.Option<Key>, Database.DatabaseError>;
    /** Adds grants to the session under `key`. */
    readonly grant: (key: Key, grants: Grants) => Effect.Effect<void, Database.DatabaseError>;
  }
>()("@agx-hub/server/McpContexts") {}
