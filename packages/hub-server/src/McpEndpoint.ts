import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Harness from "@agx-hub/domain/Harness";
import * as Resource from "@agx-hub/domain/Resource";
import * as Selection from "@agx-hub/domain/Selection";
import type * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as AccessGrants from "./AccessGrants.ts";
import * as Auth from "./Auth.ts";
import * as AuthConfig from "./AuthConfig.ts";
import * as BackgroundCallTools from "./BackgroundCallTools.ts";
import * as BackgroundCalls from "./BackgroundCalls.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as HarnessAuth from "./HarnessAuth.ts";
import * as McpChanges from "./McpChanges.ts";
import * as McpContexts from "./McpContexts.ts";
import * as McpManagement from "./McpManagement.ts";
import * as Memories from "./memory/Memories.ts";
import * as MemoryCatalog from "./memory/MemoryCatalog.ts";
import * as MemoryDream from "./memory/MemoryDream.ts";
import * as MemoryTools from "./memory/MemoryTools.ts";
import * as PromptServing from "./PromptServing.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as ServerInstructions from "./ServerInstructions.ts";
import * as SkillsServing from "./SkillsServing.ts";
import * as UpstreamTools from "./UpstreamTools.ts";
import * as UpstreamServing from "./UpstreamServing.ts";
import * as Unexpected from "./Unexpected.ts";

/** Where MCP clients find the authorization server for `/mcp` (RFC 9728), linked from every 401 challenge. */
export const protectedResourceMetadataPath = `/.well-known/oauth-protected-resource${Auth.mcpPath}` as const;

const ProtectedResourceMetadata = Schema.Struct({
  resource: Schema.String,
  resource_name: Schema.String,
  authorization_servers: Schema.Array(Schema.String),
  bearer_methods_supported: Schema.Array(Schema.String),
  scopes_supported: Schema.Array(Schema.String),
});

/** Answers with the identity the connection authenticated as: user, organization, client and credential. */
/** What `hub_whoami` answers, in snake_case like every argument and result of agx hub's tools. */
const WhoamiResult = Schema.Struct({
  user: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    email: Schema.String,
    image: Schema.NullOr(Schema.String),
  }),
  organization: Schema.NullOr(
    Schema.Struct({ id: Schema.String, name: Schema.String, slug: Schema.String, role: Schema.String }),
  ),
  client: Schema.Struct({
    id: Schema.String,
    slug: Schema.String,
    name: Schema.String,
    signals: Schema.Array(Schema.String),
    tool_loading: Schema.String,
    manage: Schema.Boolean,
  }),
  credential: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("api_token"), api_token_id: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal("oauth"),
      oauth_client_id: Schema.String,
      oauth_client_name: Schema.NullOr(Schema.String),
    }),
  ]),
});

const whoamiResult = McpServer.jsonResult(WhoamiResult);

const whoamiOf = (principal: HarnessAuth.Principal): typeof WhoamiResult.Type => ({
  user: principal.user,
  organization: principal.organization,
  client: {
    id: principal.client.id,
    slug: principal.client.slug,
    name: principal.client.name,
    signals: principal.client.signals,
    tool_loading: principal.client.toolLoading,
    manage: principal.client.manage,
  },
  credential: HarnessAuth.HarnessCredential.match(principal.credential, {
    ApiToken: ({ tokenId }) => ({ kind: "api_token" as const, api_token_id: tokenId }),
    OAuth: ({ oauthClientId, oauthClientName }) => ({
      kind: "oauth" as const,
      oauth_client_id: oauthClientId,
      oauth_client_name: oauthClientName,
    }),
  }),
});

export const whoami = McpServer.tool({
  name: "hub_whoami",
  title: "Who am I",
  description: "Returns the agx hub user, organization and client this session acts for, and the credential it uses.",
  annotations: { readOnlyHint: true, idempotentHint: true },
  parameters: Schema.Struct({}),
  handler: () =>
    Effect.gen(function* () {
      const principal = yield* HarnessAuth.CurrentPrincipal;
      return yield* whoamiResult(whoamiOf(principal)).pipe(Unexpected.orDie);
    }),
});

/** One resource of the selection, as `hub_get_context` reports it, with each rule step as a line of provenance. */
const ResourceSummary = Schema.Struct({
  id: Schema.String,
  kind: Resource.ResourceKind,
  name: Schema.String,
  description: Schema.String,
  /** MCP servers: where they are; `servers` reports how each fares. */
  url: Schema.optionalKey(Schema.String),
  /** Selected MCP servers: the user's connections they are used with, the first served under the server's ID. */
  connections: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The connections it is on request with: ask for them with hub_request_access. */
  requestable: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * MCP servers whose policy rules tightened: the server's own policy, then each tightening. A tool call gets the
   * strictest any of them gives the tool; in each, the tool's own name wins over patterns (`*` any characters), then
   * the longest pattern.
   */
  policies: Schema.optionalKey(Schema.Array(Resource.McpServerPolicy)),
  /** Skills: the name the harness gets the skill under. */
  served_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Instructions: where they go among the others, lower first. */
  order: Schema.optionalKey(Schema.Int),
  provenance: Schema.Array(Schema.String),
});
type ResourceSummary = typeof ResourceSummary.Type;

/** A context as agx hub's tools report it: a path (with its repository's remote, when known), a remote, or none. */
const ContextJson = Schema.Struct({
  kind: Schema.Literals(["path", "git_remote", "none"]),
  path: Schema.optionalKey(Schema.String),
  git_remote: Schema.optionalKey(Schema.String),
});

const contextJson = (context: Selection.Context): typeof ContextJson.Type =>
  Selection.Context.match(context, {
    Path: ({ path, gitRemote }) =>
      gitRemote === undefined
        ? { kind: "path" as const, path }
        : { kind: "path" as const, path, git_remote: gitRemote },
    GitRemote: ({ gitRemote }) => ({ kind: "git_remote" as const, git_remote: gitRemote }),
    None: () => ({ kind: "none" as const }),
  });

/** A problem with the configuration a selection met, as agx hub's tools report it. */
const IssueJson = Schema.Struct({
  kind: Schema.Literals([
    "missing_resource",
    "missing_bundle",
    "missing_context",
    "bundle_cycle",
    "skill_name_conflict",
  ]),
  rule_id: Schema.optionalKey(Schema.String),
  resource_id: Schema.optionalKey(Schema.String),
  bundle_id: Schema.optionalKey(Schema.String),
  context_id: Schema.optionalKey(Schema.String),
  via: Schema.optionalKey(Schema.Array(Schema.String)),
  path: Schema.optionalKey(Schema.Array(Schema.String)),
  served_name: Schema.optionalKey(Schema.String),
  kept_by: Schema.optionalKey(Schema.String),
});

const issueJson = (issue: Selection.Issue): typeof IssueJson.Type =>
  Selection.Issue.match(issue, {
    MissingResource: ({ ruleId, resourceId, via }) => ({
      kind: "missing_resource" as const,
      rule_id: ruleId,
      resource_id: resourceId,
      via,
    }),
    MissingBundle: ({ ruleId, bundleId, via }) => ({
      kind: "missing_bundle" as const,
      rule_id: ruleId,
      bundle_id: bundleId,
      via,
    }),
    MissingContext: ({ ruleId, contextId }) => ({
      kind: "missing_context" as const,
      rule_id: ruleId,
      context_id: contextId,
    }),
    BundleCycle: ({ ruleId, path }) => ({ kind: "bundle_cycle" as const, rule_id: ruleId, path }),
    SkillNameConflict: ({ servedName, resourceId, keptBy }) => ({
      kind: "skill_name_conflict" as const,
      served_name: servedName,
      resource_id: resourceId,
      kept_by: keptBy,
    }),
  });

const ContextSummary = Schema.Struct({
  client: Schema.Struct({ id: Schema.String, slug: Schema.String, name: Schema.String }),
  /** The launch the context is kept for (`X-Agx-Launch`), if the harness's launcher sent one. */
  launch: Schema.NullOr(Schema.String),
  context: ContextJson,
  /** The harness the session comes from (the context signal `harness:<name>`); `null` when unknown. */
  harness: Schema.NullOr(Schema.String),
  /** The context's signals, which rules' signal conditions match: the client's, the harness's and the request's. */
  signals: Schema.Array(Schema.String),
  /** The signals this session set with `hub_set_context`. */
  request_signals: Schema.Array(Schema.String),
  /**
   * What the request's `X-Agx-*` headers say: the context, used until `hub_set_context` sets one, signals, always part
   * of `signals`, the harness, which wins over `clientInfo`, and the harness definition (`harness-def:<name>`).
   */
  headers: Schema.Struct({
    context: ContextJson,
    signals: Schema.Array(Schema.String),
    harness: Schema.NullOr(Schema.String),
    harness_definition: Schema.NullOr(Schema.String),
  }),
  /** How the client's sessions get upstream tools: listed (`native`) or through `hub_search_tools` (`search`). */
  tool_loading: Schema.String,
  teams: Schema.Array(Selection.TeamRef),
  selected: Schema.Array(ResourceSummary),
  /** What is on request: ask for it with hub_request_access. */
  requestable: Schema.Array(ResourceSummary),
  excluded: Schema.Array(ResourceSummary),
  issues: Schema.Array(IssueJson),
  /** The selected MCP servers: whether their tools are served, and what to do when they are not. */
  servers: Schema.Array(UpstreamServing.ServerReport),
  /** Where memory is on: how to use it, and the memories that apply here, as the server instructions have them. */
  memory: Schema.optionalKey(Schema.String),
});
type ContextSummary = typeof ContextSummary.Type;
const contextSummaryResult = McpServer.jsonResult(ContextSummary);

const summarize = (entry: Selection.Entry, selection: Selection.Selection): ResourceSummary => {
  const { resource } = entry;
  const base = {
    id: resource.id,
    kind: Resource.kindOf(resource.spec),
    name: resource.name,
    description: resource.description,
    provenance: [
      ...entry.steps.map((step) => SelectionEngine.describeStep(step, selection)),
      ...entry.granted.map((connection) =>
        connection === Resource.defaultConnection
          ? "granted on request for this session"
          : `granted on request with connection ${connection} for this session`,
      ),
      ...entry.tightenings.map((tightening) => {
        const ctx = tightening.contextName === null ? "" : ` [${tightening.contextName}]`;
        const note = tightening.ruleDescription === "" ? "" : ` — ${tightening.ruleDescription}`;
        return `"${tightening.ruleName}"${ctx} (${SelectionEngine.ruleLabel(tightening.owner, tightening.matched, selection)}): tightens policy${note}`;
      }),
    ],
  };
  const summary: Types.Mutable<ResourceSummary> = Resource.ResourceSpec.match(resource.spec, {
    McpServer: ({ url }): ResourceSummary => ({ ...base, url }),
    Skill: (skill): ResourceSummary => ({ ...base, served_name: Resource.servedNameOf(skill) }),
    Instructions: ({ order }): ResourceSummary => ({ ...base, order }),
    Prompt: (): ResourceSummary => base,
    Memory: (): ResourceSummary => base,
  });
  if (entry.connections.length > 0) {
    summary.connections = entry.connections;
  }
  if (entry.requestable.length > 0) {
    summary.requestable = entry.requestable;
  }
  if (entry.tightenings.length > 0) {
    summary.policies = Selection.policiesOf(entry);
  }
  return summary;
};

const summary = (
  selection: Selection.Selection,
  principal: HarnessAuth.Principal,
  key: McpContexts.Key,
  kept: McpContexts.Kept,
  headers: McpContexts.FromHeaders,
  harness: Harness.HarnessName | null,
  servers: ReadonlyArray<UpstreamServing.ServerReport>,
  memory: string | undefined,
): ContextSummary => {
  const base = {
    client: { id: principal.client.id, slug: principal.client.slug, name: principal.client.name },
    launch: key.launch,
    context: contextJson(selection.context),
    harness,
    signals: selection.signals,
    request_signals: kept.signals,
    headers: {
      context: contextJson(headers.context),
      signals: headers.signals,
      harness: headers.harness,
      harness_definition: headers.harnessDefinition,
    },
    tool_loading: principal.client.toolLoading,
    teams: selection.teams,
    selected: selection.selected.map((entry) => summarize(entry, selection)),
    requestable: selection.requestable.map((entry) => summarize(entry, selection)),
    excluded: selection.excluded.map((entry) => summarize(entry, selection)),
    issues: selection.issues.map(issueJson),
    servers,
  };
  return memory === undefined ? base : { ...base, memory };
};

const summaryResult = (value: ContextSummary) => contextSummaryResult(value).pipe(Unexpected.orDie);

/** The instructions resources of a selection by order, then ID, each under its name. */
export const instructionsOf = (selection: Selection.Selection): ReadonlyArray<ServerInstructions.Section> =>
  selection.selected
    .flatMap(({ resource }) =>
      Resource.ResourceSpec.match(resource.spec, {
        Instructions: ({ content, order }) =>
          content.trim().length === 0 ? [] : [{ id: resource.id, name: resource.name, order, text: content.trim() }],
        McpServer: () => [],
        Skill: () => [],
        Prompt: () => [],
        Memory: () => [],
      }),
    )
    .toSorted(
      Order.combine(
        Order.mapInput(Order.Number, (entry) => entry.order),
        Order.mapInput(Order.String, (entry) => entry.id),
      ),
    )
    // agx hub heads each instruction with its name, so the text itself carries none.
    .map(({ name, text }) => ({ name, text: `## ${name}\n\n${text}` }));

// The version is read leniently: a client whose version is no string still names its harness.
const ClientInfo = Schema.Struct({ name: Schema.String, version: Schema.optionalKey(Schema.Unknown) });

/**
 * The client name and version a request carries: in `initialize` (2025-era clients, once per connection), or in every
 * request's `_meta` (2026-07-28 clients).
 */
const ClientInfoCarrier = Schema.Union([
  Schema.Struct({ method: Schema.Literal("initialize"), params: Schema.Struct({ clientInfo: ClientInfo }) }),
  Schema.Struct({
    params: Schema.Struct({ _meta: Schema.Struct({ "io.modelcontextprotocol/clientInfo": ClientInfo }) }),
  }),
]);
const decodeClientInfo = Schema.decodeUnknownOption(ClientInfoCarrier);
const isString = Schema.is(Schema.String);

const agentInfoOf = ({ params }: typeof ClientInfoCarrier.Type): typeof ClientInfo.Type => {
  if ("clientInfo" in params) {
    return params.clientInfo;
  }
  const { _meta: meta } = params;
  return meta["io.modelcontextprotocol/clientInfo"];
};

const MetaSignals = Schema.Struct({
  params: Schema.Struct({
    _meta: Schema.Struct({
      [ContextSignal.metaKey]: Schema.optionalKey(Schema.Array(Schema.String)),
      [ContextSignal.legacyMetaKey]: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  }),
});
const decodeMetaSignals = Schema.decodeUnknownOption(MetaSignals);

/** The context signals a request sends in `_meta` (`agx-hub/signals`, or legacy `agx-hub/tags`). */
export const signalsOfBody = (body: Schema.Json): ReadonlyArray<ContextSignal.ContextSignal> =>
  Option.match(decodeMetaSignals(body), {
    onNone: () => [],
    onSome: ({ params }) => {
      const { _meta: meta } = params;
      return ContextSignal.union(meta[ContextSignal.metaKey] ?? [], meta[ContextSignal.legacyMetaKey] ?? []);
    },
  });

/** The longest agent name and version the audit log keeps, in characters; agents assert them, so they are cut. */
const agentNameChars = 100;
const agentVersionChars = 40;

const clipped = (value: string, chars: number): string | null => {
  const trimmed = Array.from(value.trim()).slice(0, chars).join("").trim();
  return trimmed === "" ? null : trimmed;
};

/** The `clientInfo` a request's body carries, if any, trimmed and cut for keeping. */
export const agentOfBody = (body: Schema.Json): McpContexts.AgentInfo | null =>
  Option.match(decodeClientInfo(body), {
    onNone: () => null,
    onSome: (carrier) => {
      const info = agentInfoOf(carrier);
      const name = clipped(info.name, agentNameChars);
      return name === null
        ? null
        : { name, version: isString(info.version) ? clipped(info.version, agentVersionChars) : null };
    },
  });

/** The harness a request's body names, if any. */
export const harnessOfBody = (body: Schema.Json): Harness.HarnessName | null => {
  const agent = agentOfBody(body);
  return agent === null ? null : Harness.normalize(agent.name);
};

const SetContextParameters = Schema.Struct({
  path: Schema.optionalKey(
    Selection.Context.cases.Path.fields.path.annotate({
      description: "The absolute path of the working directory on this client",
    }),
  ),
  git_remote: Schema.optionalKey(
    Selection.Context.cases.GitRemote.fields.gitRemote.annotate({
      description:
        "The Git remote URL of the repository, e.g. git@github.com:org/repo.git; with path, the repository there",
    }),
  ),
  signals: Schema.optionalKey(
    ContextSignal.ContextSignals.annotate({
      description:
        "Context signals for this session, replacing the ones set before (e.g. project:foo); [] clears them. " +
        "Rules and named contexts match them beside the client's, the harness's and the launcher's",
    }),
  ),
});

/** What the arguments change; they decoded through the context's own field schemas already. */
const toChange = (
  params: typeof SetContextParameters.Type,
): Effect.Effect<McpContexts.Change, McpError.McpToolError> => {
  const { path, git_remote: gitRemote, signals } = params;
  if (path === undefined && gitRemote === undefined && signals === undefined) {
    return Effect.fail(McpError.toolError("hub_set_context", "Pass path, git_remote or signals"));
  }
  const context = path === undefined && gitRemote === undefined ? undefined : Selection.contextOf(path, gitRemote);
  return Effect.succeed({ context, signals });
};

/**
 * `/mcp`: the MCP endpoint harnesses connect to, authenticated per request by API token or OAuth access token, and
 * its protected resource metadata. A request without a valid credential gets 401 with a `WWW-Authenticate` challenge
 * naming the metadata, which is how MCP clients discover the authorization server.
 */
export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const config = yield* AuthConfig.AuthConfig;
    const server = yield* McpServer.McpServer;
    const harnessAuth = yield* HarnessAuth.HarnessAuth;
    const configuration = yield* Configuration.Configuration;
    const contexts = yield* McpContexts.McpContexts;
    const skillsServing = yield* SkillsServing.SkillsServing;
    const upstreamTools = yield* UpstreamTools.UpstreamTools;
    const management = yield* McpManagement.McpManagement;
    const accessGrants = yield* AccessGrants.AccessGrants;
    const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
    const memories = yield* Memories.Memories;
    const { instructionsBudget } = yield* ServerConfig.ServerConfig;
    // One notifier per context key, so changes reach only the streams of the connections they concern; events from
    // any replica arrive through the bus (see `McpChanges`).
    const changes = yield* McpChanges.McpChanges;
    const events = yield* EventBus.EventBus;
    const origin = config.publicUrl.origin;
    const resourceMetadataUrl = `${origin}${protectedResourceMetadataPath}`;

    // A 2025-era client's cancellation may reach another replica than the one running its call; that replica
    // publishes it, and every replica hands it to its MCP server, which cancels the call if it runs there.
    const cancellations = yield* events.subscribe;
    yield* PubSub.take(cancellations).pipe(
      Effect.flatMap((event) =>
        EventBus.Event.guards.CallCancelled(event) ? Effect.asVoid(server.cancel(event.call)) : Effect.void,
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    const metadata = HttpServerResponse.schemaJson(ProtectedResourceMetadata)({
      resource: `${origin}${Auth.mcpPath}`,
      resource_name: "agx-hub",
      authorization_servers: [`${origin}${Auth.basePath}`],
      bearer_methods_supported: ["header"],
      scopes_supported: [...Auth.scopes],
    });
    for (const path of [protectedResourceMetadataPath, "/.well-known/oauth-protected-resource"] as const) {
      yield* router.add("GET", path, metadata);
    }

    const challenge = (error: HarnessAuth.Unauthenticated) => {
      const params = [
        `resource_metadata="${resourceMetadataUrl}"`,
        ...(error.invalidToken
          ? [`error="invalid_token"`, `error_description="The access token is unknown, expired or revoked"`]
          : []),
      ];
      return HttpServerResponse.jsonUnsafe(
        { error: error.invalidToken ? "invalid_token" : "unauthorized" },
        { status: 401, headers: { "www-authenticate": `Bearer ${params.join(", ")}` } },
      );
    };

    yield* router.add(
      "*",
      Auth.mcpPath,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const principal = yield* harnessAuth.authenticate(request.headers);
        const key = McpContexts.keyOf(principal, request.headers);
        const notifier = yield* changes.notifierFor(EventBus.contextIdentity(key));

        // The body is cached, so `McpServer` reads it again for free.
        const body = request.method === "POST" ? yield* Effect.option(request.json) : Option.none();
        const headers = McpContexts.fromHeaders(request.headers);
        // A launcher's header wins: through it, every harness may reach agx hub on the launcher's own OAuth client
        // or `clientInfo`.
        const sent = Option.match(body, { onNone: () => null, onSome: agentOfBody });
        const named = headers.harness ?? (sent === null ? null : Harness.normalize(sent.name));
        const kept = yield* contexts.get(key);
        const info = sent ?? kept.agent;
        if (
          (named !== null && named !== kept.harness) ||
          (sent !== null && (sent.name !== kept.agent?.name || sent.version !== kept.agent.version))
        ) {
          yield* contexts.setAgent(key, named ?? kept.harness, info);
        }
        const registered = HarnessAuth.HarnessCredential.guards.OAuth(principal.credential)
          ? principal.credential.oauthClientName
          : null;
        const harness = named ?? kept.harness ?? (registered === null ? null : Harness.normalize(registered));
        const requestSignals = Option.match(body, { onNone: () => [], onSome: signalsOfBody });
        // Which agent this is, for the audit log.
        const agent: Audit.Agent = {
          harness,
          harnessDefinition: headers.harnessDefinition,
          name: info?.name ?? null,
          version: info?.version ?? null,
          launch: key.launch,
        };

        const resolve = (now: McpContexts.Kept) => {
          // An agent that set its context has moved on from the directory it was launched in.
          const context = Selection.Context.guards.None(now.context) ? headers.context : now.context;
          const signals = SelectionEngine.contextSignals(
            principal.client,
            harness,
            ...[now.signals, headers.signals, requestSignals].map(ContextSignal.withoutReserved),
            headers.harnessDefinition === null ? [] : [ContextSignal.harnessDefinition(headers.harnessDefinition)],
          );
          return principal.organization === null
            ? Effect.succeed<Selection.Selection>({
                client: principal.client,
                context,
                signals,
                teams: [],
                selected: [],
                requestable: [],
                excluded: [],
                issues: [],
              })
            : configuration.resolve(
                principal.organization.id,
                principal.user.id,
                principal.client,
                context,
                signals,
                now.grants.resources,
              );
        };

        const selection = yield* resolve(kept);
        const upstream = yield* upstreamTools.forConnection(principal, selection, {
          key,
          grants: kept.grants,
          agent,
        });
        const servedSkills = new Map<string, Array<string>>();
        for (const skill of SelectionEngine.servedSkillsOf(selection)) {
          servedSkills.set(skill.sourceId, [...(servedSkills.get(skill.sourceId) ?? []), skill.servedName]);
        }
        yield* changes.watch(EventBus.contextIdentity(key), {
          organizationId: principal.organization?.id ?? null,
          userId: principal.user.id,
          serverIds: upstream.serverIds,
          skills: servedSkills,
        });

        const fullInstructions = McpContexts.wantsFullInstructions(request.headers);
        /** The memory catalog in a selection's context; `undefined` where memory is off. */
        const memoryIn = (found: Selection.Selection) =>
          principal.organization === null || !MemoryTools.isOn(found)
            ? Effect.undefined
            : memories.catalog(
                { organizationId: principal.organization.id, userId: principal.user.id },
                { clientId: principal.client.id, context: found.context, signals: found.signals },
                MemoryCatalog.limitFor(fullInstructions ? Number.POSITIVE_INFINITY : instructionsBudget),
              );
        const memory = yield* memoryIn(selection);

        const getContext = McpServer.tool({
          name: "hub_get_context",
          title: "Get context",
          description:
            "Returns the context agx hub serves this connection for (client, the path and Git remote its launcher sent or hub_set_context set, and its context signals) and the resources selected for it, with why each is on or off.",
          annotations: { readOnlyHint: true, idempotentHint: true },
          parameters: Schema.Struct({}),
          handler: () =>
            summaryResult(summary(selection, principal, key, kept, headers, harness, upstream.servers, memory)),
        });

        const setContext = McpServer.tool({
          name: "hub_set_context",
          title: "Set context",
          description:
            "Tells agx hub what this connection works on: the working directory (path), the repository (git_remote) or both, and context signals (signals, e.g. project:foo) that rules and named contexts match. Pass any of them; a new path or git_remote replaces both, signals left out stay. This wins over the context the launcher sent. agx hub recomputes the selected resources and signals tools, prompts and resources list_changed. Returns the new context, as hub_get_context does.",
          annotations: { idempotentHint: true },
          parameters: SetContextParameters,
          handler: (params) =>
            Effect.gen(function* () {
              const change = yield* toChange(params);
              const now = yield* contexts.set(key, change);
              const next = yield* resolve(now);
              const nextUpstream = yield* upstreamTools.forConnection(principal, next, {
                key,
                grants: now.grants,
                agent,
              });
              yield* events.publish(EventBus.Event.cases.ContextChanged.make({ context: key }));
              return yield* summaryResult(
                summary(next, principal, key, now, headers, harness, nextUpstream.servers, yield* memoryIn(next)),
              );
            }).pipe(Unexpected.orDie),
        });

        const preparedSkills = yield* skillsServing.forSelection(
          principal.organization?.id ?? null,
          selection,
          memory === undefined
            ? []
            : [
                {
                  name: MemoryDream.skillName,
                  description: MemoryDream.skillDescription,
                  skillMd: MemoryDream.skillMd,
                },
              ],
        );
        const caller: McpManagement.Caller | null =
          principal.organization !== null
            ? {
                principal,
                member: { userId: principal.user.id, membership: principal.organization },
                key,
                agent,
                selection,
                headers,
              }
            : null;
        const managementCaller = principal.client.manage ? caller : null;
        // Only a credential the user let manage agx hub gets the management tools, and only in an organization.
        const rawManagementTools = managementCaller !== null ? management.toolsFor(managementCaller) : [];
        const backgroundManagementByName = new Map(
          (managementCaller !== null ? management.toolsFor(managementCaller, { background: true }) : []).map((tool) => [
            tool.name,
            tool,
          ]),
        );
        // Empty where memory is off.
        const rawMemoryTools = caller === null ? [] : management.memoryToolsFor(caller);
        const backgroundMemoryByName = new Map(
          (caller === null ? [] : management.memoryToolsFor(caller, { background: true })).map((tool) => [
            tool.name,
            tool,
          ]),
        );
        const member =
          principal.organization === null ? null : { userId: principal.user.id, membership: principal.organization };
        const hasRequestAccess =
          member !== null && (AccessGrants.requestableOf(selection).length > 0 || kept.grants.resources.length > 0);
        const rawRequestTools = hasRequestAccess
          ? [accessGrants.requestTool({ principal, member, key, selection })]
          : [];
        const backgroundRequestTool = hasRequestAccess
          ? accessGrants.requestTool({ principal, member, key, selection, background: true })
          : undefined;
        const instructions = ServerInstructions.assemble(
          {
            instructions: instructionsOf(selection),
            onRequest: AccessGrants.instructionsOf(selection),
            skills: preparedSkills.line,
            memory,
            management: rawManagementTools.length === 0 ? undefined : McpManagement.instructions,
          },
          fullInstructions ? Number.POSITIVE_INFINITY : instructionsBudget,
        );
        const skills = yield* preparedSkills.serve(instructions.overflow);

        const wrapHub = (kind: "hub" | "management" | "access", tool: McpServer.Tool<never>) =>
          BackgroundCallTools.wrapHubTool(principal, key, backgroundCalls, kind, tool);
        const whoamiBound: McpServer.Tool<never> = {
          ...whoami,
          handler: (args, call) =>
            whoami.handler(args, call).pipe(Effect.provideService(HarnessAuth.CurrentPrincipal, principal)),
        };
        const wrappedWhoami = wrapHub("hub", whoamiBound);
        const wrappedGetContext = wrapHub("hub", getContext);
        const wrappedSetContext = wrapHub("hub", setContext);
        const managementTools = rawManagementTools.map((tool) => wrapHub("management", tool));
        const memoryTools = rawMemoryTools.map((tool) => wrapHub("management", tool));
        const requestTools = rawRequestTools.map((tool) => wrapHub("access", tool));
        const wrappedSkillsTools = skills.tools.map((tool) => wrapHub("hub", tool));
        const wrappedUpstreamTools = upstream.tools.map((tool) =>
          tool.name === "hub_search_tools" ? wrapHub("hub", tool) : tool,
        );

        const hubTools = new Map<string, BackgroundCallTools.HubToolEntry>();
        for (const tool of [whoamiBound, getContext, setContext, ...skills.tools]) {
          hubTools.set(tool.name, { tool, kind: "hub" });
        }
        for (const tool of rawManagementTools) {
          hubTools.set(tool.name, {
            tool,
            backgroundTool:
              tool.name === "hub_apply" || tool.name === "hub_edit_skill"
                ? backgroundManagementByName.get(tool.name)
                : undefined,
            kind: "management",
          });
        }
        for (const tool of rawMemoryTools) {
          hubTools.set(tool.name, {
            tool,
            backgroundTool: MemoryTools.mayAsk(tool.name) ? backgroundMemoryByName.get(tool.name) : undefined,
            kind: "management",
          });
        }
        for (const tool of rawRequestTools) {
          hubTools.set(tool.name, { tool, backgroundTool: backgroundRequestTool, kind: "access" });
        }
        for (const tool of upstream.tools) {
          if (tool.name === "hub_search_tools" || tool.name === "hub_call_tool") {
            hubTools.set(tool.name, { tool, kind: "hub" });
          }
        }
        const callTools = BackgroundCallTools.toolsFor({
          principal,
          key,
          backgroundCalls,
          contexts,
          upstream,
          hubTools,
        });

        return yield* server
          .serve({
            tools: [
              wrappedWhoami,
              wrappedGetContext,
              wrappedSetContext,
              ...callTools,
              ...managementTools,
              ...memoryTools,
              ...requestTools,
              ...wrappedUpstreamTools,
              ...wrappedSkillsTools,
            ],
            prompts: [PromptServing.promptsOf(selection), upstream.prompts],
            resources: [upstream.resources],
            instructions: instructions.text,
            skills: skills.skills,
            notifier,
            clientKey: EventBus.contextIdentity(key),
            onCancel: (call) => events.publish(EventBus.Event.cases.CallCancelled.make({ call })),
            onListen: upstream.listen,
          })
          .pipe(Effect.provideService(HarnessAuth.CurrentPrincipal, principal));
      }).pipe(
        Effect.catchTag("Unauthenticated", (error) => Effect.succeed(challenge(error))),
        Unexpected.orDie,
      ),
    );
  }),
);
