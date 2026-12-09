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
import * as Resource from "@agx-hub/domain/Resource";
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import type * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as AccessGrants from "./AccessGrants.ts";
import * as AuthConfig from "./AuthConfig.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as McpContexts from "./McpContexts.ts";
import * as ToolSearch from "./ToolSearch.ts";
import type * as UpstreamCall from "./UpstreamCall.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamPool from "./UpstreamPool.ts";
import * as UpstreamAccess from "./UpstreamAccess.ts";

/** MCP tool names: 1 to 128 of `A-Z a-z 0-9 _ - .`. */
export const maxToolName = 128;
const separator = "__";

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
export interface ServerReport extends Schema.Schema.Type<typeof ServerReport> {}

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

const proxiedPattern = /^agx-hub\+([a-z0-9][a-z0-9-]{0,127}):/;

/** The server and upstream URI a proxied URI names; `None` for any other URI. */
export const parseProxiedUri = (uri: string): Option.Option<{ readonly serverId: string; readonly uri: string }> => {
  const match = proxiedPattern.exec(uri);
  const serverId = match?.[1];
  return serverId === undefined ? Option.none() : Option.some({ serverId, uri: uri.slice(uriPrefix(serverId).length) });
};

/** The upstream part of one MCP request: the tools, prompts and resources to serve and how each server fared. */
export interface Upstream {
  readonly tools: ReadonlyArray<McpServer.Tool<never>>;
  readonly prompts: McpServer.Prompts<never>;
  readonly resources: McpServer.Resources<never>;
  readonly servers: ReadonlyArray<ServerReport>;
  /** The ready servers by URL: what events about upstream servers are matched against. */
  readonly serverIds: ReadonlyMap<string, ReadonlyArray<string>>;
  /**
   * Keeps the ready servers' connections open, listening to their servers, until the scope closes, and subscribes to
   * the proxied resource URIs the filter names. Failures are logged, not raised: a listener carries on without them.
   */
  readonly listen: (filter: McpSchema.ListenFilter) => Effect.Effect<void, never, Scope.Scope>;
}

/** A selected server with one of the user's connections to it. */
interface ServerEntry {
  readonly resource: Resource.Resource;
  readonly spec: typeof Resource.ResourceSpec.cases.McpServer.Type;
  readonly connection: Resource.ConnectionName;
  /** What its tools, prompts and resources are namespaced with (see the module's documentation). */
  readonly servedId: string;
  /** Its name in messages: the resource's, with the connection's unless it is the first. */
  readonly label: string;
  /** What its calls get: its own policy tightened by the rules that apply (`Selection.Entry.policy`). */
  readonly policy: Resource.McpServerPolicy;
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

/**
 * The servers of a selection, once per connection each is used with. A server that takes no personal connection is
 * reached the same way whichever connection a rule named, so it is served once.
 */
export const serverEntries = (selection: Selection.Selection): ReadonlyArray<ServerEntry> =>
  selection.selected.flatMap((entry): ReadonlyArray<ServerEntry> => {
    const spec = entry.resource.spec;
    if (!Resource.ResourceSpec.guards.McpServer(spec)) {
      return [];
    }
    const personal = Resource.personalMethods(spec.auth).length > 0;
    const connections = personal && entry.connections.length > 0 ? entry.connections : [Resource.defaultConnection];
    return connections.map((connection, index) => ({
      resource: entry.resource,
      spec,
      connection,
      servedId: index === 0 ? entry.resource.id : `${entry.resource.id}-${connection}`,
      label: index === 0 ? entry.resource.name : `${entry.resource.name} (${connection})`,
      policy: entry.policy ?? spec.policy,
    }));
  });

/** A server agx hub can reach for the connection. */
export interface ReadyServer extends ServerEntry {
  readonly key: UpstreamPool.PoolKey;
}

const noPrompts: McpServer.Prompts<never> = { list: Effect.succeed([]), get: () => Effect.succeedNone };
const noResources: McpServer.Resources<never> = {
  list: Effect.succeed([]),
  templates: Effect.succeed([]),
  read: () => Effect.succeedNone,
};
const emptyUpstream: Upstream = {
  tools: [],
  prompts: noPrompts,
  resources: noResources,
  servers: [],
  serverIds: new Map(),
  listen: () => Effect.void,
};

const SearchParameters = Schema.Struct({
  query: Schema.String.annotate({
    description: "Words to look for in tool names, titles and descriptions; empty lists every tool",
  }),
  server: Schema.optionalKey(Schema.String.annotate({ description: "Only search this server (its ID)" })),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});

const CallParameters = Schema.Struct({
  server: Schema.String.annotate({ description: "The server's ID, as hub_search_tools answers it" }),
  tool: Schema.String.annotate({ description: "The tool's name on that server" }),
  arguments: Schema.optionalKey(McpSchema.ToolArguments),
});

const SearchResult = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({
      server: Schema.String,
      name: Schema.String,
      title: Schema.NullOr(Schema.String),
      description: Schema.String,
      input_schema: McpSchema.JsonSchemaObject,
    }),
  ),
  errors: Schema.Array(Schema.Struct({ server: Schema.String, message: Schema.String })),
});
type SearchResult = typeof SearchResult.Type;

const report = (
  entry: ServerEntry,
  fields: Pick<ServerReport, "status" | "tools"> & Partial<Pick<ServerReport, "message" | "connect_url">>,
): ServerReport => ({
  id: entry.servedId,
  resource_id: entry.resource.id,
  connection: entry.connection,
  name: entry.label,
  status: fields.status,
  tools: fields.tools,
  message: fields.message ?? null,
  connect_url: fields.connect_url ?? null,
});

const serverList = (servers: ReadonlyArray<ReadyServer>) =>
  servers.map((server) => `${server.servedId} (${server.label})`).join(", ");

/** A JSON-RPC error answering a prompt or resource request that `server` failed. */
const requestFailed = (server: ReadyServer) => (error: McpError.McpProtocolError | UpstreamPool.UpstreamFailed) =>
  Predicate.isTagged(error, "McpProtocolError") && error.code === -32_602
    ? McpError.invalidParams(error.description)
    : McpError.internalError(`${server.label} failed: ${error.message}`);

/** What a server lists, or nothing when it cannot be listed (the failure is logged). */
const listedOr = <A>(server: ReadyServer, list: Effect.Effect<ReadonlyArray<A>, UpstreamPool.UpstreamFailed>) =>
  list.pipe(
    Effect.catchTag("UpstreamFailed", (error) =>
      Effect.as(
        Effect.logWarning("Left out an upstream server's list").pipe(
          Effect.annotateLogs({ server: server.servedId, error: error.message }),
        ),
        [],
      ),
    ),
  );

const serverOf = (servers: ReadonlyArray<ReadyServer>, serverId: string) =>
  Option.fromUndefinedOr(servers.find((server) => server.servedId === serverId));

const logged =
  (server: ReadyServer, what: string) => (error: McpError.McpProtocolError | UpstreamPool.UpstreamFailed) =>
    Effect.logWarning(what).pipe(Effect.annotateLogs({ server: server.servedId, error: error.message }));

const namespacedPrompt = (serverId: string, prompt: McpSchema.Prompt): McpSchema.Prompt => ({
  name: namespacedName(serverId, prompt.name),
  title: prompt.title,
  description: prompt.description,
  arguments: prompt.arguments,
});

const proxiedResource = (serverId: string, resource: McpSchema.Resource): McpSchema.Resource => ({
  uri: proxiedUri(serverId, resource.uri),
  name: resource.name,
  title: resource.title,
  description: resource.description,
  mimeType: resource.mimeType,
});

const proxiedTemplate = (serverId: string, template: McpSchema.ResourceTemplate): McpSchema.ResourceTemplate => ({
  uriTemplate: proxiedUri(serverId, template.uriTemplate),
  name: template.name,
  title: template.title,
  description: template.description,
  mimeType: template.mimeType,
});

const proxiedContents = (serverId: string, item: McpSchema.ResourceContents): McpSchema.ResourceContents => ({
  uri: proxiedUri(serverId, item.uri),
  mimeType: item.mimeType,
  text: item.text,
  blob: item.blob,
});

export const make = Effect.fn("UpstreamServing.make")(function* (
  pool: UpstreamPool.UpstreamPool,
  callUpstream: UpstreamCall.UpstreamCall,
) {
  const credentials = yield* UpstreamCredentials.UpstreamCredentials;
  const authConfig = yield* AuthConfig.AuthConfig;
  const origin = authConfig.publicUrl.origin;

  const connectUrl = (resourceId: string, connection: Resource.ConnectionName) =>
    `${origin}/connections?connect=${encodeURIComponent(resourceId)}` +
    (connection === Resource.defaultConnection ? "" : `&connection=${encodeURIComponent(connection)}`);

  /** The servers of a selection, with agx hub's access to each for the target. */
  const resolveServers = Effect.fn("UpstreamTools.resolveServers")(function* (
    target: UpstreamAccess.Target,
    entries: ReadonlyArray<ServerEntry>,
  ) {
    return yield* Effect.forEach(
      entries,
      (entry) =>
        Effect.map(credentials.access(target, entry.spec, entry.resource, entry.connection), (access) => ({
          entry,
          access,
        })),
      { concurrency: 8 },
    );
  });

  const forConnection = Effect.fn("UpstreamTools.forConnection")(function* (
    principal: HarnessAuth.Principal,
    selection: Selection.Selection,
    session: ContextGrants,
  ) {
    const organization = principal.organization;
    const all = serverEntries(selection);
    // A served ID that is another selected server's ID (`work-api` turned on with `work`'s connection `api`) or an
    // earlier one's would make their names ambiguous: the later one is left out.
    const resourceIds = new Set<string>(all.map((entry) => entry.resource.id));
    const taken = new Set<string>();
    const clashes: Array<ServerReport> = [];
    const entries = all.filter((entry) => {
      const clash =
        taken.has(entry.servedId) || (entry.servedId !== entry.resource.id && resourceIds.has(entry.servedId));
      taken.add(entry.servedId);
      if (clash) {
        clashes.push(
          report(entry, {
            status: "error",
            tools: 0,
            message: `Not served: ${entry.servedId} is the ID of another server here; turn one of them off`,
          }),
        );
      }
      return !clash;
    });
    if (
      organization === null ||
      (entries.length === 0 &&
        AccessGrants.requestableOf(selection).length === 0 &&
        session.grants.resources.length === 0)
    ) {
      return emptyUpstream;
    }
    const target: UpstreamAccess.Target = {
      organizationId: organization.id,
      userId: principal.user.id,
      teamIds: selection.teams.map((team) => team.id),
    };
    const resolved = yield* resolveServers(target, entries);

    const served = yield* Effect.forEach(
      resolved,
      ({ entry, access }) =>
        UpstreamAccess.Access.match(access, {
          NeedsConnection: ({ kinds }) =>
            Effect.succeed({
              report: report(entry, {
                status: "needs_connection",
                tools: 0,
                message: kinds.includes("oauth")
                  ? `Sign in to ${entry.label} in agx hub to use it`
                  : `Enter your ${kinds.includes("bearer") ? "token" : "headers"} for ${entry.label} in agx hub to use it`,
                connect_url: connectUrl(entry.resource.id, entry.connection),
              }),
              tools: [],
              ready: Option.none<ReadyServer>(),
            }),
          Unavailable: ({ reason }) =>
            Effect.succeed({
              report: report(entry, { status: "unavailable", tools: 0, message: reason }),
              tools: [],
              ready: Option.none<ReadyServer>(),
            }),
          Ready: ({ credentialId, key, via }) => {
            const server: ReadyServer = {
              ...entry,
              key: new UpstreamPool.PoolKey({
                url: entry.spec.url,
                credentialId,
                accessKey: key,
                personal: via === "personal",
              }),
            };
            if (principal.client.toolLoading === "search") {
              // Listed lazily by `hub_search_tools`; a cached list, if any, gives the count.
              const cachedList = pool.tools.cached(server.key);
              return Effect.map(cachedList, (cached) => ({
                report: report(entry, {
                  status: "ok",
                  tools: Option.match(cached, {
                    onNone: () => 0,
                    onSome: (tools) =>
                      tools.filter((tool) => Resource.policyOf(entry.policy, tool.name) !== "block").length,
                  }),
                }),
                tools: [],
                ready: Option.some(server),
              }));
            }
            return pool.tools.get(server.key).pipe(
              Effect.map((tools) => {
                const listed = nativeTools(principal, organization.id, session, server, tools);
                return {
                  report: report(entry, { status: "ok", tools: listed.length }),
                  tools: listed,
                  ready: Option.some(server),
                };
              }),
              Effect.catchTag("UpstreamFailed", (error) =>
                Effect.succeed({
                  report: report(entry, { status: "error", tools: 0, message: error.message }),
                  tools: [],
                  ready: Option.none<ReadyServer>(),
                }),
              ),
            );
          },
        }),
      { concurrency: 8 },
    );

    const callable = served.flatMap(({ ready }) => Option.toArray(ready));
    const onRequest = AccessGrants.requestableOf(selection).filter(({ entry }) =>
      Resource.ResourceSpec.guards.McpServer(entry.resource.spec),
    );
    const searching =
      (principal.client.toolLoading === "search" && entries.length > 0) ||
      onRequest.length > 0 ||
      session.grants.resources.length > 0;
    const requestable = onRequest.map(({ entry }) => entry.resource.id);
    const serverIds = new Map<string, Array<string>>();
    for (const server of callable) {
      serverIds.set(server.spec.url, [...(serverIds.get(server.spec.url) ?? []), server.servedId]);
    }
    const upstream: Upstream = {
      tools: [
        ...served.flatMap(({ tools }) => tools),
        ...(searching
          ? [searchTool(callable), callTool(principal, organization.id, session, callable, requestable)]
          : []),
      ],
      prompts: promptsOf(callable),
      resources: resourcesOf(callable),
      servers: [...served.map(({ report }) => report), ...clashes],
      serverIds,
      listen: (filter) => listenTo(callable, filter),
    };
    return upstream;
  });

  /** The upstream prompt a namespaced name stands for, from the server's cached list. */
  const findPrompt = (servers: ReadonlyArray<ReadyServer>, name: string) =>
    Effect.gen(function* () {
      const serverId = name.split(separator)[0] ?? "";
      const server = serverOf(servers, serverId);
      if (Option.isNone(server)) {
        return Option.none();
      }
      const prompts = yield* pool.prompts.get(server.value.key).pipe(Effect.mapError(requestFailed(server.value)));
      return Option.map(
        Option.fromUndefinedOr(prompts.find((prompt) => namespacedName(serverId, prompt.name) === name)),
        (prompt) => ({ server: server.value, prompt }),
      );
    });

  const promptsOf = (servers: ReadonlyArray<ReadyServer>): McpServer.Prompts<never> => ({
    list: Effect.forEach(
      servers,
      (server) =>
        listedOr(
          server,
          Effect.map(pool.prompts.get(server.key), (prompts) =>
            prompts.map((prompt) => namespacedPrompt(server.servedId, prompt)),
          ),
        ),
      { concurrency: 8 },
    ).pipe(Effect.map((lists) => lists.flat())),
    get: (name, args) =>
      Effect.flatMap(findPrompt(servers, name), (found) =>
        Option.match(found, {
          onNone: () => Effect.succeedNone,
          onSome: ({ server, prompt }) =>
            pool.client(server.key).pipe(
              Effect.flatMap((client) => client.getPrompt(prompt.name, args)),
              Effect.scoped,
              Effect.mapError(requestFailed(server)),
              Effect.asSome,
            ),
        }),
      ),
    complete: (name, argument) =>
      Effect.flatMap(findPrompt(servers, name), (found) =>
        Option.match(found, {
          onNone: () => Effect.succeedNone,
          onSome: ({ server, prompt }) => completeWith(server, { type: "ref/prompt", name: prompt.name }, argument),
        }),
      ),
  });

  /** Suggestions from the server; none when it offers no completions or fails (logged). */
  const completeWith = (server: ReadyServer, ref: McpSchema.CompletionRef, argument: McpSchema.CompletionArgument) =>
    pool.client(server.key).pipe(
      Effect.flatMap((client) => client.complete(ref, argument)),
      Effect.scoped,
      Effect.catchTags({
        McpProtocolError: (error) =>
          Effect.as(Effect.logDebug("An upstream server answered no completions", error), McpSchema.noCompletion),
        UpstreamFailed: (error) =>
          Effect.as(Effect.logDebug("An upstream server answered no completions", error), McpSchema.noCompletion),
      }),
      Effect.asSome,
    );

  const resourcesOf = (servers: ReadonlyArray<ReadyServer>): McpServer.Resources<never> => {
    const lists = Effect.forEach(
      servers,
      (server) =>
        pool.resources.get(server.key).pipe(
          Effect.map((listed) => ({ server, ...listed })),
          Effect.catchTag("UpstreamFailed", (error) =>
            Effect.as(
              Effect.logWarning("Left out an upstream server's resources").pipe(
                Effect.annotateLogs({ server: server.servedId, error: error.message }),
              ),
              { server, resources: [], templates: [] },
            ),
          ),
        ),
      { concurrency: 8 },
    );
    const proxied = (uri: string) =>
      Option.flatMap(parseProxiedUri(uri), (parsed) =>
        Option.map(serverOf(servers, parsed.serverId), (server) => ({ server, uri: parsed.uri })),
      );
    return {
      list: Effect.map(lists, (all) =>
        all.flatMap(({ server, resources }) => resources.map((resource) => proxiedResource(server.servedId, resource))),
      ),
      templates: Effect.map(lists, (all) =>
        all.flatMap(({ server, templates }) => templates.map((template) => proxiedTemplate(server.servedId, template))),
      ),
      read: (uri) =>
        Option.match(proxied(uri), {
          onNone: () => Effect.succeedNone,
          onSome: ({ server, uri: upstreamUri }) =>
            pool.client(server.key).pipe(
              Effect.flatMap((client) => client.readResource(upstreamUri)),
              Effect.scoped,
              Effect.mapError(requestFailed(server)),
              Effect.map((contents) => Option.some(contents.map((item) => proxiedContents(server.servedId, item)))),
            ),
        }),
      complete: (uriTemplate, argument) =>
        Option.match(proxied(uriTemplate), {
          onNone: () => Effect.succeedNone,
          onSome: ({ server, uri: upstreamTemplate }) =>
            completeWith(server, { type: "ref/resource", uri: upstreamTemplate }, argument),
        }),
    };
  };

  /** Holds every server's connection, and the resource subscriptions the filter names, until the scope closes. */
  const listenTo = (servers: ReadonlyArray<ReadyServer>, filter: McpSchema.ListenFilter) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        servers,
        (server) =>
          pool
            .client(server.key)
            .pipe(Effect.catchTag("UpstreamFailed", logged(server, "Could not listen to an upstream server"))),
        { concurrency: 8, discard: true },
      );
      yield* Effect.forEach(
        filter.resourceSubscriptions,
        (uri) =>
          Option.match(
            Option.flatMap(parseProxiedUri(uri), (parsed) =>
              Option.map(serverOf(servers, parsed.serverId), (server) => ({ server, uri: parsed.uri })),
            ),
            {
              onNone: () => Effect.void,
              onSome: ({ server, uri: upstreamUri }) =>
                pool.client(server.key).pipe(
                  Effect.flatMap((client) => client.subscribeResource(upstreamUri)),
                  Effect.catchTags({
                    McpProtocolError: logged(server, "Could not subscribe to an upstream resource"),
                    UpstreamFailed: logged(server, "Could not subscribe to an upstream resource"),
                  }),
                ),
            },
          ),
        { concurrency: 8, discard: true },
      );
    });

  const nativeTools = (
    principal: HarnessAuth.Principal,
    organizationId: Session.OrganizationId,
    session: ContextGrants,
    server: ReadyServer,
    tools: ReadonlyArray<McpSchema.Tool>,
  ): ReadonlyArray<McpServer.Tool<never>> => {
    const seen = new Set<string>();
    return tools.flatMap((tool): ReadonlyArray<McpServer.Tool<never>> => {
      const name = namespacedName(server.servedId, tool.name);
      if (Resource.policyOf(server.policy, tool.name) === "block" || seen.has(name)) {
        return [];
      }
      seen.add(name);
      return [
        {
          name,
          title: tool.title ?? tool.annotations?.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
          handler: (args, call) =>
            callUpstream(principal, organizationId, session, server, tool.name, args, call).pipe(
              Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die }),
            ),
        },
      ];
    });
  };

  const searchTool = (servers: ReadonlyArray<ReadyServer>) =>
    McpServer.tool({
      name: "hub_search_tools",
      title: "Search tools",
      description:
        `Searches the tools of the MCP servers agx hub serves this connection` +
        (servers.length === 0 ? "" : `: ${serverList(servers)}`) +
        `. Answers each matching tool's server, name, description and input schema; run one with hub_call_tool.`,
      annotations: { readOnlyHint: true, idempotentHint: true },
      parameters: SearchParameters,
      handler: (params) =>
        Effect.gen(function* () {
          const scope = params.server === undefined ? servers : servers.filter((s) => s.servedId === params.server);
          const lists = yield* Effect.forEach(
            scope,
            (server) =>
              pool.tools.get(server.key).pipe(
                Effect.map((tools) => ({ server, tools, error: null })),
                Effect.catchTag("UpstreamFailed", (error) =>
                  Effect.succeed({ server, tools: [], error: error.message }),
                ),
              ),
            { concurrency: 8 },
          );
          const candidates = lists.flatMap(({ server, tools }) =>
            tools
              .filter((tool) => Resource.policyOf(server.policy, tool.name) !== "block")
              .map((tool) => ({
                server: server.servedId,
                name: tool.name,
                title: tool.title,
                description: tool.description,
                tool,
              })),
          );
          const ranked = ToolSearch.rank(candidates, params.query).slice(0, params.limit ?? 10);
          const result: SearchResult = {
            tools: ranked.map(({ server, tool }) => ({
              server,
              name: tool.name,
              title: tool.title ?? null,
              description: tool.description ?? "",
              input_schema: tool.inputSchema,
            })),
            errors: lists.flatMap(({ server, error }) =>
              error === null ? [] : [{ server: server.servedId, message: error }],
            ),
          };
          return yield* McpServer.jsonResult(SearchResult, result).pipe(Effect.orDie);
        }),
    });

  const callTool = (
    principal: HarnessAuth.Principal,
    organizationId: Session.OrganizationId,
    session: ContextGrants,
    servers: ReadonlyArray<ReadyServer>,
    requestable: ReadonlyArray<string>,
  ) =>
    McpServer.tool({
      name: "hub_call_tool",
      title: "Call a tool",
      description:
        `Calls a tool of an MCP server agx hub serves this connection, by server ID and tool name (see hub_search_tools)` +
        (servers.length === 0 ? "" : `. Servers: ${serverList(servers)}`) +
        `.`,
      parameters: CallParameters,
      handler: (params, call) => {
        const server = servers.find((candidate) => candidate.servedId === params.server);
        return server === undefined
          ? Effect.fail(
              McpError.toolError(
                "hub_call_tool",
                requestable.includes(params.server)
                  ? `${params.server} is on request here: call hub_request_access for it first`
                  : `No server ${params.server} is available here; see hub_search_tools`,
              ),
            )
          : callUpstream(principal, organizationId, session, server, params.tool, params.arguments ?? {}, call).pipe(
              Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die }),
            );
      },
    });

  return { forConnection };
});
