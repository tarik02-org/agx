/**
 * What a connection is served of its selection's upstream MCP servers: tools, prompts and resources of agx hub's
 * `/mcp` endpoint, and how each server fares.
 *
 * How tools reach the harness is the credential's choice (`ApiToken.ToolLoading`), not the server's:
 *
 * - `native`: every tool the policy does not block is listed as `<serverId>__<tool>` and forwarded.
 * - `search`: none is listed; `hub_search_tools` searches the tools of every server by name, title and description
 *   (ranked by `ToolSearch`) and answers their schemas, and `hub_call_tool` calls one.
 * - Prompts of every ready server are listed as `<serverId>__<prompt>`, the tools' namespacing.
 * - Resources and resource templates of every ready server are listed under `agx-hub+<serverId>:<upstream URI>`
 *   (see `proxiedUri` for why).
 *
 * `<serverId>` is a served ID: a server selected with several of the user's connections (`Selection.Entry`) is served
 * once per connection, the first under the resource's ID and each other one under `<resourceId>-<connection>`.
 *
 * A server whose listing fails or is slow keeps its last list (see `UpstreamPool`); one never listed yet is left out and
 * reported in `hub_get_context`, as is one that needs the user to connect first, with a link to do so.
 *
 * A `native` credential also gets `hub_search_tools` and `hub_call_tool` while anything is on request for its session or was
 * granted to it (see `AccessGrants`): a harness that does not list tools again mid-session still reaches a server it
 * was granted.
 */
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Audit from "@agx-hub/domain/Audit";
import type * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as McpContexts from "./McpContexts.ts";
import type * as Database from "./Database.ts";
import type * as UpstreamPool from "./UpstreamPool.ts";

/** MCP tool names: 1 to 128 of `A-Z a-z 0-9 _ - .`. */
export const maxToolName = 128;
export const separator = "__";

/**
 * The name a native server's tool is listed under: `<serverId>__<tool>`. A tool name with characters MCP names do not
 * allow, or one too long to fit, is cleaned and cut, with a hash of the original name to keep it apart.
 */
export const namespacedName = (serverId: string, tool: string): string => {
  const clean = tool.replaceAll(/[^A-Za-z0-9_.-]/g, "_");
  const full = `${serverId}${separator}${clean}`;
  if (clean === tool && full.length <= maxToolName) {
    return full;
  }
  const hash = (Hash.string(tool) >>> 0).toString(36);
  const room = Math.max(0, maxToolName - serverId.length - separator.length - hash.length - 1);
  return `${serverId}${separator}${clean.slice(0, room)}_${hash}`;
};

/** How one selected server fares for the connection, as `hub_get_context` reports it. */
export const ServerReport = Schema.Struct({
  /** The served ID its tools, prompts and resources are namespaced with, and `hub_search_tools` and `hub_call_tool` take. */
  id: Schema.String,
  resource_id: Schema.String,
  /** The user's connection it is used with (`default` unless a rule named another). */
  connection: Schema.String,
  name: Schema.String,
  /**
   * `ok`: its tools are served; `error`: it could not be reached or listed; `needs_connection`: the user connects it
   * first, at `connect_url`; `unavailable`: its shared credential cannot be used, see `message`.
   */
  status: Schema.Literals(["ok", "error", "needs_connection", "unavailable"]),
  /** The tools served (listed, or searchable for a `search` credential); blocked ones do not count. */
  tools: Schema.Int,
  message: Schema.NullOr(Schema.String),
  connect_url: Schema.NullOr(Schema.String),
});
export type ServerReport = typeof ServerReport.Type;

/**
 * The scheme prefix of the resources of server `serverId`. Resource URIs need a mapping that names the server, unlike
 * the URIs of tools, which are names: two servers may serve the same URI (`file:///README.md`), and a read must reach
 * the server that listed it, on any replica, without state. Prefixing the scheme keeps the upstream URI verbatim after
 * the prefix, so the mapping reverses by stripping it (no escaping that a template expansion could break), a template
 * maps to a template that expands the same way, and a client cannot mistake a remote server's `file:` URI for a file
 * on its own client. `+` is a scheme character and server IDs are slugs, so `agx-hub+<serverId>` is a valid scheme.
 */
export const uriPrefix = (serverId: string): string => `agx-hub+${serverId}:`;

/** The URI agx hub serves an upstream resource (or template) under. */
export const proxiedUri = (serverId: string, uri: string): string => `${uriPrefix(serverId)}${uri}`;

/** The upstream part of one MCP request: the tools, prompts and resources to serve and how each server fared. */
export interface Upstream {
  readonly tools: ReadonlyArray<McpServer.Tool<never>>;
  readonly prompts: McpServer.Prompts<never>;
  readonly resources: McpServer.Resources<never>;
  readonly servers: ReadonlyArray<ServerReport>;
  /** The ready servers by URL: what events about upstream servers are matched against. */
  readonly serverIds: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Starts an upstream tool explicitly in the background by served server ID and tool name (`hub_call_start`). */
  readonly startTool: (
    serverId: string,
    tool: string,
    args: McpSchema.ToolArguments,
  ) => Effect.Effect<McpSchema.CallToolResult, McpError.McpToolError>;
  /**
   * Keeps the ready servers' connections open, listening to their servers, until the scope closes, and subscribes to
   * the proxied resource URIs the filter names. Failures are logged, not raised: a listener carries on without them.
   */
  readonly listen: (filter: McpSchema.ListenFilter) => Effect.Effect<void, never, Scope.Scope>;
}

/** A selected server with one of the user's connections to it. */
export interface ServerEntry {
  readonly resource: Resource.Resource;
  readonly spec: typeof Resource.ResourceSpec.cases.McpServer.Type;
  readonly connection: Resource.ConnectionName;
  /** What its tools, prompts and resources are namespaced with (see the module's documentation). */
  readonly servedId: string;
  /** Its name in messages: the resource's, with the connection's unless it is the first. */
  readonly label: string;
  /** What its calls get the strictest of (`Resource.toolPolicy`): its own policy and the applying rules' tightenings. */
  readonly policies: ReadonlyArray<Resource.McpServerPolicy>;
}

/**
 * The context a request belongs to (`McpContexts`), which agx hub keeps in place of an MCP session: its key, what
 * the user granted it, and the agent it said it is, which its calls are recorded with.
 */
export interface ContextGrants {
  readonly key: McpContexts.Key;
  readonly grants: McpContexts.Grants;
  readonly agent: Audit.Agent;
}

/** A server agx hub can reach for the connection. */
export interface ReadyServer extends ServerEntry {
  readonly key: UpstreamPool.PoolKey;
}

/** The upstream MCP servers of a connection's selection, served through agx hub's `/mcp` endpoint. */
export class UpstreamServing extends Context.Service<
  UpstreamServing,
  {
    /** The tools and reports of the selection's MCP servers for a connection. */
    readonly forConnection: (
      principal: HarnessAuth.Principal,
      selection: Selection.Selection,
      session: ContextGrants,
    ) => Effect.Effect<Upstream, Database.DatabaseError | Schema.SchemaError | UpstreamPool.AccessFailure>;
  }
>()("@agx-hub/server/UpstreamServing") {}
