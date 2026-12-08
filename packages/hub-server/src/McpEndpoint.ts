import { ContextTag, Harness, Resource, Selection } from "@agx-hub/domain";
import type { ToolCall } from "@agx-hub/domain";
import { McpError, McpServer } from "@agx-hub/mcp";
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
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as HarnessAuth from "./HarnessAuth.ts";
import * as McpChanges from "./McpChanges.ts";
import * as McpContexts from "./McpContexts.ts";
import * as McpManagement from "./McpManagement.ts";
import * as PromptServing from "./PromptServing.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as ServerInstructions from "./ServerInstructions.ts";
import * as SkillsServing from "./SkillsServing.ts";
import * as UpstreamTools from "./UpstreamTools.ts";

/** Where MCP clients find the authorization server for `/mcp` (RFC 9728), linked from every 401 challenge. */
export const protectedResourceMetadataPath = `/.well-known/oauth-protected-resource${Auth.mcpPath}` as const;

const ProtectedResourceMetadata = Schema.Struct({
  resource: Schema.String,
  resource_name: Schema.String,
  authorization_servers: Schema.Array(Schema.String),
  bearer_methods_supported: Schema.Array(Schema.String),
  scopes_supported: Schema.Array(Schema.String),
});

/** Answers with the identity the connection authenticated as: user, organization, machine and credential. */
export const whoami = McpServer.tool({
  name: "whoami",
  title: "Who am I",
  description: "Returns the agx hub user, organization and machine this connection acts for.",
  annotations: { readOnlyHint: true, idempotentHint: true },
  parameters: Schema.Struct({}),
  handler: () =>
    Effect.gen(function* () {
      const principal = yield* HarnessAuth.CurrentPrincipal;
      return yield* McpServer.jsonResult(HarnessAuth.Principal, principal).pipe(Effect.orDie);
    }),
});

/** One resource of the selection, as `get_context` reports it, with each rule step as a line of provenance. */
const ResourceSummary = Schema.Struct({
  id: Schema.String,
  kind: Resource.ResourceKind,
  name: Schema.String,
  description: Schema.String,
  /** MCP servers: where they are; `servers` reports how each fares. */
  url: Schema.optionalKey(Schema.String),
  /** Selected MCP servers: the user's connections they are used with, the first served under the server's ID. */
  connections: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The connections it is on request with: ask for them with request_access. */
  requestable: Schema.optionalKey(Schema.Array(Schema.String)),
  /** MCP servers: the tool policy calls get, when rules tightened the server's own. */
  policy: Schema.optionalKey(Resource.McpServerPolicy),
  /** Skills: the name the harness gets the skill under. */
  servedName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Instructions: where they go among the others, lower first. */
  order: Schema.optionalKey(Schema.Int),
  provenance: Schema.Array(Schema.String),
});
type ResourceSummary = typeof ResourceSummary.Type;

const ContextSummary = Schema.Struct({
  machine: Schema.Struct({ id: Schema.String, name: Schema.String }),
  /** The name from the `X-Agx-Session` header the context is kept under, if the client sent one. */
  session: Schema.NullOr(Schema.String),
  context: Selection.Context,
  /** The harness the connection comes from (the context tag `harness:<name>`); `null` when unknown. */
  harness: Schema.NullOr(Schema.String),
  /** The context's tags, which rules' tag conditions match: the machine's, the harness's, the credential's, the client's. */
  tags: Schema.Array(Schema.String),
  /** The tags this connection set with `set_context`. */
  clientTags: Schema.Array(Schema.String),
  /**
   * What the request's `X-Agx-*` headers say: the context, used until `set_context` sets one, tags, always part of
   * `tags`, the harness, which wins over `clientInfo`, and the harness definition's name (`harness-name:<name>`).
   */
  headers: Schema.Struct({
    context: Selection.Context,
    tags: Schema.Array(Schema.String),
    harness: Schema.NullOr(Schema.String),
    harnessName: Schema.NullOr(Schema.String),
  }),
  /** How this credential gets upstream tools: listed (`native`) or through `search_tools` (`search`). */
  toolLoading: Schema.String,
  teams: Schema.Array(Selection.TeamRef),
  selected: Schema.Array(ResourceSummary),
  /** What is on request: ask for it with request_access. */
  requestable: Schema.Array(ResourceSummary),
  excluded: Schema.Array(ResourceSummary),
  issues: Schema.Array(Selection.Issue),
  /** The selected MCP servers: whether their tools are served, and what to do when they are not. */
  servers: Schema.Array(UpstreamTools.ServerReport),
});
type ContextSummary = typeof ContextSummary.Type;

const summarize = (entry: Selection.Entry, selection: Selection.Selection): ResourceSummary => {
  const { resource } = entry;
  const base = {
    id: resource.id,
    kind: resource.spec._tag,
    name: resource.name,
    description: resource.description,
    provenance: [
      ...entry.steps.map((step) => SelectionEngine.describeStep(step, selection)),
      ...entry.granted.map((connection) =>
        connection === Resource.defaultConnection
          ? "granted on request for this session"
          : `granted on request with connection ${connection} for this session`,
      ),
      ...entry.tightenings.map(
        (tightening) =>
          `${SelectionEngine.ruleLabel(tightening.owner, tightening.matched, selection)}: tightens policy`,
      ),
    ],
  };
  const summary: Types.Mutable<ResourceSummary> = Resource.ResourceSpec.match(resource.spec, {
    McpServer: ({ url }): ResourceSummary => ({ ...base, url }),
    Skill: (skill): ResourceSummary => ({ ...base, servedName: Resource.servedNameOf(skill) }),
    Instructions: ({ order }): ResourceSummary => ({ ...base, order }),
    Prompt: (): ResourceSummary => base,
  });
  if (entry.connections.length > 0) {
    summary.connections = entry.connections;
  }
  if (entry.requestable.length > 0) {
    summary.requestable = entry.requestable;
  }
  if (entry.policy !== null && entry.tightenings.length > 0) {
    summary.policy = entry.policy;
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
  servers: ReadonlyArray<UpstreamTools.ServerReport>,
): ContextSummary => ({
  machine: { id: principal.machine.id, name: principal.machine.name },
  session: key.session,
  context: selection.context,
  harness,
  tags: selection.tags,
  clientTags: kept.tags,
  headers,
  toolLoading: principal.toolLoading,
  teams: selection.teams,
  selected: selection.selected.map((entry) => summarize(entry, selection)),
  requestable: selection.requestable.map((entry) => summarize(entry, selection)),
  excluded: selection.excluded.map((entry) => summarize(entry, selection)),
  issues: selection.issues,
  servers,
});

const summaryResult = (value: ContextSummary) => McpServer.jsonResult(ContextSummary, value).pipe(Effect.orDie);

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

const clientInfoOf = ({ params }: typeof ClientInfoCarrier.Type): typeof ClientInfo.Type => {
  if ("clientInfo" in params) {
    return params.clientInfo;
  }
  const { _meta: meta } = params;
  return meta["io.modelcontextprotocol/clientInfo"];
};

const MetaTags = Schema.Struct({
  params: Schema.Struct({ _meta: Schema.Struct({ [ContextTag.metaKey]: Schema.Array(Schema.String) }) }),
});
const decodeMetaTags = Schema.decodeUnknownOption(MetaTags);

/** The context tags a request sends for itself in its `_meta` (`ContextTag.metaKey`); malformed ones are ignored. */
export const tagsOfBody = (body: Schema.Json): ReadonlyArray<ContextTag.ContextTag> =>
  Option.match(decodeMetaTags(body), {
    onNone: () => [],
    onSome: ({ params }) => {
      const { _meta: meta } = params;
      return ContextTag.union(meta[ContextTag.metaKey]);
    },
  });

/** The longest client name and version the audit log keeps, in characters; clients assert them, so they are cut. */
const clientNameChars = 100;
const clientVersionChars = 40;

const clipped = (value: string, chars: number): string | null => {
  const trimmed = Array.from(value.trim()).slice(0, chars).join("").trim();
  return trimmed === "" ? null : trimmed;
};

/** The `clientInfo` a request's body carries, if any, trimmed and cut for keeping. */
export const clientOfBody = (body: Schema.Json): McpContexts.ClientInfo | null =>
  Option.match(decodeClientInfo(body), {
    onNone: () => null,
    onSome: (carrier) => {
      const info = clientInfoOf(carrier);
      const name = clipped(info.name, clientNameChars);
      return name === null
        ? null
        : { name, version: isString(info.version) ? clipped(info.version, clientVersionChars) : null };
    },
  });

/** The harness a request's body names, if any. */
export const harnessOfBody = (body: Schema.Json): Harness.HarnessName | null => {
  const client = clientOfBody(body);
  return client === null ? null : Harness.normalize(client.name);
};

const SetContextParameters = Schema.Struct({
  path: Schema.optionalKey(
    Selection.Context.cases.Path.fields.path.annotate({
      description: "The absolute path of the working directory on this machine",
    }),
  ),
  gitRemote: Schema.optionalKey(
    Selection.Context.cases.GitRemote.fields.gitRemote.annotate({
      description:
        "The Git remote URL of the repository, e.g. git@github.com:org/repo.git; with path, the repository there",
    }),
  ),
  tags: Schema.optionalKey(
    ContextTag.ContextTags.annotate({
      description:
        "Context tags for this connection, replacing the ones set before (e.g. project:foo); [] clears them. " +
        "Rules match them beside the machine's, the harness's, the credential's and the launcher's",
    }),
  ),
});

/** What the arguments change; they decoded through the context's own field schemas already. */
const toChange = (
  params: typeof SetContextParameters.Type,
): Effect.Effect<McpContexts.Change, McpError.McpToolError> => {
  const { path, gitRemote, tags } = params;
  if (path === undefined && gitRemote === undefined && tags === undefined) {
    return Effect.fail(McpError.toolError("set_context", "Pass path, gitRemote or tags"));
  }
  const context = path === undefined && gitRemote === undefined ? undefined : Selection.contextOf(path, gitRemote);
  return Effect.succeed({ context, tags });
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
        const sent = Option.match(body, { onNone: () => null, onSome: clientOfBody });
        const named = headers.harness ?? (sent === null ? null : Harness.normalize(sent.name));
        const kept = yield* contexts.get(key);
        const client = sent ?? kept.client;
        if (
          (named !== null && named !== kept.harness) ||
          (sent !== null && (sent.name !== kept.client?.name || sent.version !== kept.client.version))
        ) {
          yield* contexts.setClient(key, named ?? kept.harness, client);
        }
        const registered = HarnessAuth.HarnessCredential.guards.OAuth(principal.credential)
          ? principal.credential.clientName
          : null;
        const harness = named ?? kept.harness ?? (registered === null ? null : Harness.normalize(registered));
        const requestTags = Option.match(body, { onNone: () => [], onSome: tagsOfBody });
        // Which agent this is, for the audit log: the launcher's harness definition, else the client's own name.
        const agent: ToolCall.Agent = {
          harness,
          name: headers.harnessName ?? client?.name ?? null,
          version: client?.version ?? null,
          session: key.session,
        };

        const resolve = (now: McpContexts.Kept) => {
          // An agent that set its context has moved on from the directory it was launched in.
          const context = Selection.Context.guards.None(now.context) ? headers.context : now.context;
          const tags = SelectionEngine.contextTags(
            principal.machine,
            harness,
            ...[principal.tags, now.tags, headers.tags, requestTags].map(ContextTag.withoutReserved),
            headers.harnessName === null ? [] : [ContextTag.harnessName(headers.harnessName)],
          );
          return principal.organization === null
            ? Effect.succeed<Selection.Selection>({
                machine: principal.machine,
                context,
                tags,
                teams: [],
                selected: [],
                requestable: [],
                excluded: [],
                issues: [],
              })
            : configuration.resolve(
                principal.organization.id,
                principal.user.id,
                principal.machine,
                context,
                tags,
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

        const getContext = McpServer.tool({
          name: "get_context",
          title: "Get context",
          description:
            "Returns the context agx hub serves this connection for (machine, the path and Git remote its launcher sent or set_context set, and its context tags) and the resources selected for it, with why each is on or off.",
          annotations: { readOnlyHint: true, idempotentHint: true },
          parameters: Schema.Struct({}),
          handler: () => summaryResult(summary(selection, principal, key, kept, headers, harness, upstream.servers)),
        });

        const setContext = McpServer.tool({
          name: "set_context",
          title: "Set context",
          description:
            "Tells agx hub what this connection works on: the working directory (path), the repository (gitRemote) or both, and context tags (tags, e.g. project:foo) that rules match. Pass any of them; a new path or gitRemote replaces both, tags left out stay. This wins over the context the launcher sent. agx hub recomputes the selected resources and signals tools, prompts and resources list_changed. Returns the new context, as get_context does.",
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
              return yield* summaryResult(summary(next, principal, key, now, headers, harness, nextUpstream.servers));
            }).pipe(Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die })),
        });

        const preparedSkills = yield* skillsServing.forSelection(principal.organization?.id ?? null, selection);
        // Only a credential the user let manage agx hub gets the management tools, and only in an organization.
        const managementTools =
          principal.manage && principal.organization !== null
            ? management.toolsFor({
                principal,
                member: { userId: principal.user.id, membership: principal.organization },
                key,
                agent,
                selection,
              })
            : [];
        const member =
          principal.organization === null ? null : { userId: principal.user.id, membership: principal.organization };
        const requestTools =
          member !== null && (AccessGrants.requestableOf(selection).length > 0 || kept.grants.resources.length > 0)
            ? [accessGrants.requestTool({ principal, member, key, selection })]
            : [];
        const fullInstructions = McpContexts.wantsFullInstructions(request.headers);
        const instructions = ServerInstructions.assemble(
          {
            instructions: instructionsOf(selection),
            onRequest: AccessGrants.instructionsOf(selection),
            skills: preparedSkills.line,
            management: managementTools.length === 0 ? undefined : McpManagement.instructions,
          },
          fullInstructions ? Number.POSITIVE_INFINITY : instructionsBudget,
        );
        const skills = yield* preparedSkills.serve(instructions.overflow);

        return yield* server
          .serve({
            tools: [
              whoami,
              getContext,
              setContext,
              ...managementTools,
              ...requestTools,
              ...upstream.tools,
              ...skills.tools,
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
        Effect.catchTags({
          SqlError: (error) => Effect.die(error),
          SchemaError: (error) => Effect.die(error),
        }),
      ),
    );
  }),
);
