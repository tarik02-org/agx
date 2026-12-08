/**
 * Serves MCP over streamable HTTP with tools, prompts and resources whose handlers are Effects.
 *
 * Serving is stateless, one SDK server per HTTP request, through the SDK's `createMcpHandler`: it serves the
 * 2026-07-28 revision (stateless by design: every request carries its own envelope) and answers 2025-era clients with
 * its stateless fallback, so no session store is kept and any replica can answer any request. What is served comes
 * from a `Definition` computed per request, which is where the hub resolves the caller's selection from its
 * credentials.
 *
 * Change notifications (`tools/prompts/resources list_changed`, `resources/updated`) reach clients from a `Notifier`.
 * The Skills extension defines no notification of its own: a change of the skills served is `resources/list_changed`,
 * with `resources/updated` for the `skill://` URIs a stream asked for (`Notifier.skillsChanged`). They reach clients:
 *
 * - 2026-07-28 clients open `subscriptions/listen` streams, which the SDK serves from the notifier's bus, filtered by
 *   what each stream asked for (resource URIs included);
 * - 2025-era clients open a GET stream after `initialize`. The SDK's stateless fallback answers that with 405, so
 *   `McpGetStream` serves it: the list changes of the notifier, as unsolicited notifications. There is no 2025 session,
 *   so `resources/subscribe` is not offered to them.
 *
 * Either stream runs the definition's `onListen` for as long as it is open, which is how a hub keeps what feeds the
 * notifier (upstream connections, say) alive while someone listens.
 */
import type {
  CallToolResult as SdkCallToolResult,
  CompleteResult as SdkCompleteResult,
  ElicitRequestFormParams,
  GetPromptResult as SdkGetPromptResult,
  InputRequiredResult as SdkInputRequiredResult,
  ListPromptsResult as SdkListPromptsResult,
  ListResourcesResult as SdkListResourcesResult,
  ListResourceTemplatesResult as SdkListResourceTemplatesResult,
  McpServerOptions as SdkMcpServerOptions,
  ReadResourceResult as SdkReadResourceResult,
  ServerContext as SdkServerContext,
  ServerEvent,
  ServerEventBus,
  StandardSchemaWithJSON,
  ToolAnnotations as SdkToolAnnotations,
} from "@modelcontextprotocol/server";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  InMemoryServerEventBus,
  inputRequired,
  inputResponse,
  McpServer as SdkMcpServer,
  ProtocolError,
} from "@modelcontextprotocol/server";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Headers from "effect/http/Headers";
import * as HttpEffect from "effect/http/HttpEffect";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as McpCancellations from "./McpCancellations.ts";
import * as McpError from "./McpError.ts";
import * as McpGetStream from "./McpGetStream.ts";
import * as McpSchema from "./McpSchema.ts";
import * as McpSkills from "./McpSkills.ts";

/** What a user answered in a form elicitation: a value per property of its schema. */
export const ElicitedContent = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Array(Schema.String)]),
);
export type ElicitedContent = typeof ElicitedContent.Type;
const decodeElicitedContent = Schema.decodeUnknownOption(ElicitedContent);

/** The answer a client gave to a form elicitation in an earlier round of the same call. */
export interface Elicited {
  readonly action: "accept" | "decline" | "cancel";
  /** What the user entered; `undefined` unless they accepted, or when it does not fit an elicitation answer. */
  readonly content: ElicitedContent | undefined;
}

/** What a tool handler knows about the call besides its arguments, and what it can send while it runs. */
export interface ToolCall {
  /**
   * The client answers form elicitations inline: it speaks the 2026-07-28 revision, whose `input_required` results
   * carry them, and declared the `elicitation` capability. Stateless 2025-era requests have no channel for them.
   */
  readonly canElicit: boolean;
  /**
   * The client also answers URL-mode elicitations (it declared `elicitation.url`): it shows the user a link to open
   * outside the client, for what must not pass through it, such as a sign-in or a secret.
   */
  readonly canElicitUrl: boolean;
  /** The answer to the elicitation the handler asked for under `key` in an earlier round, when this is a retry. */
  readonly elicited: (key: string) => Option.Option<Elicited>;
  /** Whether the client asked for progress (sent a progress token); `progress` does nothing otherwise. */
  readonly wantsProgress: boolean;
  /** Sends `notifications/progress` for this call. Never fails: a client that went away misses it. */
  readonly progress: (progress: McpSchema.Progress) => Effect.Effect<void>;
  /** Sends a log message related to this call, if the client's log level lets it through. Never fails. */
  readonly log: (message: McpSchema.LogMessage) => Effect.Effect<void>;
}

/**
 * A tool result holding `value`, encoded through `schema`, as structured content, and as its JSON for clients that
 * read only text.
 */
export const jsonResult = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  value: S["Type"],
): Effect.Effect<McpSchema.CallToolResult, Schema.SchemaError> =>
  Effect.map(
    Effect.all([Schema.encodeEffect(schema)(value), Schema.encodeEffect(Schema.fromJsonString(schema))(value)]),
    ([structuredContent, text]) => ({ content: [McpSchema.text(text)], structuredContent }),
  );

/** A form elicitation: a message and the flat JSON Schema (primitive properties only) of what to answer. */
export interface FormElicitation {
  readonly message: string;
  readonly requestedSchema: McpSchema.JsonSchemaObject;
}

/**
 * A URL-mode elicitation: the client offers the user `url` to open in a browser. Accepting means only that they agreed
 * to open it; what happens there reaches the server another way, and the handler checks it on the retry.
 */
export interface UrlElicitation {
  readonly mode: "url";
  readonly message: string;
  readonly url: string;
}

export type Elicitation = FormElicitation | UrlElicitation;

const isUrlElicitation = (elicitation: Elicitation): elicitation is UrlElicitation =>
  "mode" in elicitation && elicitation.mode === "url";

/**
 * A handler's answer that it needs the user's input first: the client asks the user each elicitation and retries the
 * call with the answers, which the handler reads through `ToolCall.elicited`. Only for calls where `canElicit` holds.
 */
export class InputRequired extends Data.TaggedClass("InputRequired")<{
  readonly elicitations: Readonly<Record<string, Elicitation>>;
}> {}

/** What a tool handler answers: a result, or a request for input before it can answer one. */
export type ToolAnswer = McpSchema.CallToolResult | InputRequired;

export interface Tool<R> {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  /** Advertised in `tools/list` as is; arguments are not validated against it here. */
  readonly inputSchema: McpSchema.JsonSchemaObject;
  readonly annotations?: McpSchema.ToolAnnotations | undefined;
  /** Fails with `McpToolError` to answer an error result (`isError: true`). */
  readonly handler: (
    args: McpSchema.ToolArguments,
    call: ToolCall,
  ) => Effect.Effect<ToolAnswer, McpError.McpToolError, R>;
}

/**
 * A tool whose arguments decode through `parameters`; its JSON Schema is the advertised input
 * schema, and arguments that do not decode answer an error result without running `handler`.
 */
export const tool = <S extends Schema.Top, R>(options: {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly annotations?: McpSchema.ToolAnnotations | undefined;
  readonly parameters: S;
  readonly handler: (params: S["Type"], call: ToolCall) => Effect.Effect<ToolAnswer, McpError.McpToolError, R>;
}): Tool<R | S["DecodingServices"]> => {
  const document = Schema.toJsonSchemaDocument(options.parameters);
  const inputSchema =
    Object.keys(document.definitions).length === 0
      ? document.schema
      : { ...document.schema, $defs: document.definitions };
  const decode = Schema.decodeUnknownEffect(options.parameters);
  return {
    name: options.name,
    title: options.title,
    description: options.description,
    annotations: options.annotations,
    inputSchema,
    handler: (args, call) =>
      decode(args).pipe(
        Effect.mapError((error) => McpError.toolError(options.name, `Invalid arguments: ${error.message}`)),
        Effect.flatMap((params) => options.handler(params, call)),
      ),
  };
};

/** Some of the prompts one request is served; `prompts/list` concatenates every source's, in order. */
export interface Prompts<R> {
  readonly list: Effect.Effect<ReadonlyArray<McpSchema.Prompt>, never, R>;
  /** The prompt filled in with `args`; `None` when this source has no prompt of that name. */
  readonly get: (
    name: string,
    args: Readonly<Record<string, string>>,
  ) => Effect.Effect<Option.Option<McpSchema.GetPromptResult>, McpError.McpRequestError, R>;
  /** Suggestions for an argument; `None` when this source has no prompt of that name. */
  readonly complete?:
    | ((
        name: string,
        argument: McpSchema.CompletionArgument,
      ) => Effect.Effect<Option.Option<McpSchema.Completion>, McpError.McpRequestError, R>)
    | undefined;
}

/** Some of the resources one request is served; lists concatenate every source's, reads go to the first that has it. */
export interface Resources<R> {
  readonly list: Effect.Effect<ReadonlyArray<McpSchema.Resource>, never, R>;
  readonly templates: Effect.Effect<ReadonlyArray<McpSchema.ResourceTemplate>, never, R>;
  /** The resource's contents; `None` when this source does not serve `uri`. */
  readonly read: (
    uri: string,
  ) => Effect.Effect<Option.Option<ReadonlyArray<McpSchema.ResourceContents>>, McpError.McpRequestError, R>;
  /** Suggestions for a variable of a template; `None` when this source has no such template. */
  readonly complete?:
    | ((
        uriTemplate: string,
        argument: McpSchema.CompletionArgument,
      ) => Effect.Effect<Option.Option<McpSchema.Completion>, McpError.McpRequestError, R>)
    | undefined;
}

/** Publishes change events to the listen streams opened through its bus. */
export interface Notifier {
  /** The SDK event bus the streams subscribe to. */
  readonly bus: ServerEventBus;
  readonly toolsChanged: Effect.Effect<void>;
  readonly promptsChanged: Effect.Effect<void>;
  readonly resourcesChanged: Effect.Effect<void>;
  /** `notifications/resources/updated` for the streams that asked for `uri`. */
  readonly resourceUpdated: (uri: string) => Effect.Effect<void>;
  /**
   * The skills served changed: `resources/list_changed` (the Skills extension defines no notification of its own and
   * its SDK sends this one), and `resources/updated` for the `skill://` URIs open streams asked for: the index, and the
   * files of the skills named, or of every skill when `names` is `undefined`.
   */
  readonly skillsChanged: (names: ReadonlyArray<string> | undefined) => Effect.Effect<void>;
  /**
   * Records the resource URIs an open stream asked for until the returned function is called, so `skillsChanged`
   * knows which `skill://` files someone listens to: there are too many to send an update for each.
   */
  readonly holdSubscriptions: (uris: ReadonlyArray<string>) => () => void;
  /** How many streams are open on the bus now. */
  readonly listeners: Effect.Effect<number>;
}

export const makeNotifier = Effect.fn("McpServer.makeNotifier")(function* () {
  const services = yield* Effect.context<never>();
  const bus = new InMemoryServerEventBus((error) => {
    Effect.runForkWith(services)(Effect.logWarning("MCP change listener failed", error));
  });
  // How many open streams asked for each URI.
  const subscribed = new Map<string, number>();
  const holdSubscriptions = (uris: ReadonlyArray<string>) => {
    const held = [...new Set(uris)];
    for (const uri of held) {
      subscribed.set(uri, (subscribed.get(uri) ?? 0) + 1);
    }
    let live = true;
    return () => {
      if (live) {
        live = false;
        for (const uri of held) {
          const count = (subscribed.get(uri) ?? 1) - 1;
          if (count === 0) {
            subscribed.delete(uri);
          } else {
            subscribed.set(uri, count);
          }
        }
      }
    };
  };
  const skillsChanged = (names: ReadonlyArray<string> | undefined) =>
    Effect.sync(() => {
      bus.publish({ kind: "resources_list_changed" });
      const changed = names === undefined ? undefined : new Set(names);
      for (const uri of subscribed.keys()) {
        const file = McpSkills.parseUri(uri);
        if (
          uri === McpSkills.indexUri ||
          (Option.isSome(file) && (changed === undefined || changed.has(file.value.name)))
        ) {
          bus.publish({ kind: "resource_updated", uri });
        }
      }
    });
  return {
    bus,
    toolsChanged: Effect.sync(() => bus.publish({ kind: "tools_list_changed" })),
    promptsChanged: Effect.sync(() => bus.publish({ kind: "prompts_list_changed" })),
    resourcesChanged: Effect.sync(() => bus.publish({ kind: "resources_list_changed" })),
    resourceUpdated: (uri: string) => Effect.sync(() => bus.publish({ kind: "resource_updated", uri })),
    skillsChanged,
    holdSubscriptions,
    listeners: Effect.sync(() => bus.listenerCount),
  } satisfies Notifier;
});

/** What one request is served: its tools, prompts, resources, instructions and the notifier its streams listen on. */
export interface Definition<R> {
  readonly tools: ReadonlyArray<Tool<R>>;
  readonly prompts?: ReadonlyArray<Prompts<R>> | undefined;
  /** Served beside the skill files (see `skills`). */
  readonly resources?: ReadonlyArray<Resources<R>> | undefined;
  readonly instructions?: string | undefined;
  /** Served through the Skills extension when present (see `McpSkills`), and as `skill://` resources. */
  readonly skills?: McpSkills.Skills<R> | undefined;
  /** Defaults to the server's notifier; pass one per principal to notify only that principal. */
  readonly notifier?: Notifier | undefined;
  /**
   * Names the client across requests, so a 2025-era `notifications/cancelled`, which arrives in a request of its own,
   * finds the call it cancels: a key of its credential, never the credential itself, since a cancellation of a call
   * running on another replica carries it (`onCancel`). A call's key is this, the `Mcp-Session-Id` the client echoes
   * (see `McpServer`), and the request ID, so two client processes sharing a credential (and so request IDs counting
   * from 0 each) never cancel each other's calls.
   */
  readonly clientKey: string;
  /**
   * Runs when a 2025-era `notifications/cancelled` names a call that is not running on this server, with the call's
   * key: a hub with several replicas forwards it to the others, which hand it to `McpServer.cancel`.
   */
  readonly onCancel?: ((call: string) => Effect.Effect<void, never, R>) | undefined;
  /** Runs while a listen stream this request opened is open, with what the stream listens for. */
  readonly onListen?: ((filter: McpSchema.ListenFilter) => Effect.Effect<void, never, R | Scope.Scope>) | undefined;
}

export class McpServer extends Context.Service<
  McpServer,
  {
    readonly notifier: Notifier;
    /**
     * Cancels the call with this key (see `Definition.onCancel`) if it runs here; one that starts within a minute
     * after is cancelled as it starts, in case the cancellation overtook it. Answers whether it ran here.
     */
    readonly cancel: (call: string) => Effect.Effect<boolean>;
    /**
     * Answers the current HTTP request from `definition`. Handlers run with the context of this effect, so they see
     * request-scoped services such as `HttpServerRequest`.
     */
    readonly serve: <R>(
      definition: Definition<R>,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      HttpServerError.HttpServerError,
      HttpServerRequest.HttpServerRequest | R
    >;
  }
>()("@agx-hub/mcp/McpServer") {}

export interface Options {
  readonly name: string;
  readonly version: string;
  /** How often open streams get a keep-alive comment; default 15 seconds. */
  readonly keepAliveMillis?: number | undefined;
}

const isToolArguments = Schema.is(McpSchema.ToolArguments);

// The SDK takes a Standard Schema per tool; this one advertises the tool's JSON Schema as is and
// checks only that the arguments are a JSON object. Handlers decode them (see `tool`), and a hub
// leaves validation of forwarded calls to the upstream server.
const passThroughSchema = (
  jsonSchema: McpSchema.JsonSchemaObject,
): StandardSchemaWithJSON<McpSchema.ToolArguments> => ({
  "~standard": {
    version: 1,
    vendor: "@agx-hub/mcp",
    validate: (value) =>
      isToolArguments(value) ? { value } : { issues: [{ message: "Tool arguments must be a JSON object" }] },
    jsonSchema: { input: () => ({ ...jsonSchema }), output: () => ({ ...jsonSchema }) },
  },
});

const toSdkResult = (result: McpSchema.CallToolResult): SdkCallToolResult =>
  // SAFETY: content blocks keep the fields the tool produced, and the SDK validates every
  // `tools/call` result against its own schema before sending it.
  result as SdkCallToolResult;

/** The per-request client capabilities of a 2026-07-28 request, as far as elicitation goes. */
const Envelope = Schema.Struct({
  [CLIENT_CAPABILITIES_META_KEY]: Schema.Struct({
    elicitation: Schema.optional(Schema.Struct({ url: Schema.optional(Schema.Unknown) })),
  }),
});
const decodeEnvelope = Schema.decodeUnknownOption(Envelope);

const ProgressMeta = Schema.Struct({ progressToken: Schema.Union([Schema.String, Schema.Finite]) });
const decodeProgressMeta = Schema.decodeUnknownOption(ProgressMeta);

/** The params of `notifications/progress`, without the absent fields the SDK's schemas do not take. */
// A type alias, not an interface: the SDK's params type has an index signature, which only aliases satisfy.
type ProgressParams = {
  progressToken: string | number;
  progress: number;
  total?: number;
  message?: string;
};

const progressParams = (progressToken: string | number, progress: McpSchema.Progress): ProgressParams => {
  const params: ProgressParams = { progressToken, progress: progress.progress };
  if (progress.total !== undefined) {
    params.total = progress.total;
  }
  if (progress.message !== undefined) {
    params.message = progress.message;
  }
  return params;
};

// A notification that cannot be sent (the client went away) is not the handler's failure.
const send = (method: string, run: () => Promise<void>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpError.McpProtocolError({ method, description: "the notification was not sent", cause }),
  }).pipe(Effect.ignore);

const toolCall = (ctx: SdkServerContext): ToolCall => {
  const elicitation = decodeEnvelope(ctx.mcpReq.envelope).pipe(
    Option.flatMap((envelope) => Option.fromUndefinedOr(envelope[CLIENT_CAPABILITIES_META_KEY].elicitation)),
  );
  const canElicit = Option.isSome(elicitation);
  const canElicitUrl = Option.exists(elicitation, (declared) => declared.url !== undefined);
  const responses = ctx.mcpReq.inputResponses;
  const { _meta: meta } = ctx.mcpReq;
  const progressToken = decodeProgressMeta(meta).pipe(Option.map((meta) => meta.progressToken));
  return {
    canElicit,
    canElicitUrl,
    elicited: (key) => {
      const view = inputResponse(responses, key);
      return view.kind === "elicit"
        ? Option.some({ action: view.action, content: Option.getOrUndefined(decodeElicitedContent(view.content)) })
        : Option.none();
    },
    wantsProgress: Option.isSome(progressToken),
    progress: (progress) =>
      Option.match(progressToken, {
        onNone: () => Effect.void,
        onSome: (token) =>
          send("notifications/progress", () =>
            ctx.mcpReq.notify({
              method: "notifications/progress",
              params: progressParams(token, progress),
            }),
          ),
      }),
    log: (message) => send("notifications/message", () => ctx.mcpReq.log(message.level, message.data, message.logger)),
  };
};

const toSdkInputRequired = (input: InputRequired): SdkInputRequiredResult =>
  inputRequired({
    inputRequests: Object.fromEntries(
      Object.entries(input.elicitations).map(([key, elicitation]) => [
        key,
        isUrlElicitation(elicitation)
          ? inputRequired.elicitUrl({ message: elicitation.message, url: elicitation.url })
          : inputRequired.elicit({
              message: elicitation.message,
              // SAFETY: callers pass the restricted elicitation schema (an object of primitive properties), as
              // `FormElicitation` documents; the SDK checks it against the client's capabilities before sending.
              requestedSchema: elicitation.requestedSchema as ElicitRequestFormParams["requestedSchema"],
            }),
      ]),
    ),
  });

const isInputRequired = (answer: ToolAnswer): answer is InputRequired => Predicate.isTagged(answer, "InputRequired");

const runTool = <R>(
  definition: Tool<R>,
  context: Context.Context<R>,
  args: McpSchema.ToolArguments,
  ctx: SdkServerContext,
  tracking: Effect.Effect<McpCancellations.Cancellation> | undefined,
): Promise<SdkCallToolResult | SdkInputRequiredResult> =>
  Effect.runPromiseWith(context)(
    // Tracked from here, not from the request: a call the SDK refuses before it runs (an unknown tool, invalid
    // arguments) never gets here, and would stay tracked for good.
    Effect.acquireUseRelease(
      Effect.suspend((): Effect.Effect<McpCancellations.Cancellation | undefined> => tracking ?? Effect.undefined),
      (cancellation) =>
        definition.handler(args, toolCall(ctx)).pipe(
          (handled) =>
            cancellation === undefined
              ? handled
              : // The request that carries the call is still open, so it needs an answer to end; the client ignores
                // whatever answers a call it cancelled, and a cancellation is no failure to log.
                Effect.raceFirst(
                  handled,
                  Effect.as(Deferred.await(cancellation.cancelled), {
                    content: [McpSchema.text(`The call of ${definition.name} was cancelled`)],
                    isError: true,
                  } satisfies ToolAnswer),
                ),
          Effect.catchTag("McpToolError", (error) =>
            Effect.succeed<ToolAnswer>({
              content: error.content,
              isError: true,
              structuredContent: error.structuredContent,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logError("MCP tool failed", cause).pipe(
              Effect.as<ToolAnswer>({
                content: [McpSchema.text(`Tool ${definition.name} failed unexpectedly`)],
                isError: true,
              }),
            ),
          ),
          Effect.map((answer) => (isInputRequired(answer) ? toSdkInputRequired(answer) : toSdkResult(answer))),
          Effect.withSpan("McpServer.callTool", { attributes: { tool: definition.name } }),
        ),
      (cancellation) => cancellation?.done ?? Effect.void,
    ),
    { signal: ctx.mcpReq.signal },
  );

/**
 * Runs a prompt or resource handler for the SDK: its `McpRequestError` becomes the JSON-RPC error the SDK answers
 * with (the promise rejects with a `ProtocolError`); a defect is logged and answered as an internal error.
 */
const runRequest = <A, R>(
  context: Context.Context<R>,
  ctx: SdkServerContext,
  method: string,
  effect: Effect.Effect<A, McpError.McpRequestError, R>,
): Promise<A> =>
  Effect.runPromiseWith(context)(
    effect.pipe(
      Effect.catchDefect((defect) =>
        Effect.andThen(
          Effect.logError(`MCP ${method} failed`, defect),
          Effect.fail(McpError.internalError(`${method} failed unexpectedly`)),
        ),
      ),
      Effect.mapError((error) => new ProtocolError(error.code, error.description)),
      Effect.withSpan(`McpServer ${method}`),
    ),
    { signal: ctx.mcpReq.signal },
  );

/** The first `Some` the sources answer, in order. */
const firstSome = <S, A, E, R>(
  sources: ReadonlyArray<S>,
  ask: (source: S) => Effect.Effect<Option.Option<A>, E, R>,
): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.gen(function* () {
    for (const source of sources) {
      const answer = yield* ask(source);
      if (Option.isSome(answer)) {
        return answer;
      }
    }
    return Option.none<A>();
  });

/** The `registerTool` config fields agx hub sets; the SDK wants absent, not `undefined`, values. */
interface SdkToolConfig {
  title?: string;
  description?: string;
  annotations?: SdkToolAnnotations;
  inputSchema: StandardSchemaWithJSON<McpSchema.ToolArguments>;
}

const PromptArguments = Schema.Record(Schema.String, Schema.String);
const decodePromptArguments = Schema.decodeUnknownOption(PromptArguments);

const toSdkPrompts = (prompts: ReadonlyArray<McpSchema.Prompt>): SdkListPromptsResult =>
  // SAFETY: prompts decoded through agx hub's schema keep every field, and the SDK validates the result before sending.
  ({ prompts: [...prompts] }) as SdkListPromptsResult;
const toSdkPrompt = (result: McpSchema.GetPromptResult): SdkGetPromptResult =>
  // SAFETY: content blocks keep every field they were decoded with, and the SDK validates the result before sending.
  result as SdkGetPromptResult;
const toSdkResources = (resources: ReadonlyArray<McpSchema.Resource>): SdkListResourcesResult => ({
  resources: [...resources],
});
const toSdkTemplates = (templates: ReadonlyArray<McpSchema.ResourceTemplate>): SdkListResourceTemplatesResult => ({
  resourceTemplates: [...templates],
});
const toSdkContents = (contents: ReadonlyArray<McpSchema.ResourceContents>): SdkReadResourceResult =>
  // SAFETY: each item holds `text` or `blob` as its source produced it, and the SDK validates the result before sending.
  ({ contents: [...contents] }) as SdkReadResourceResult;
/** At most 100 values, as the protocol allows. */
const toSdkCompletion = (completion: McpSchema.Completion): SdkCompleteResult => {
  const result: SdkCompleteResult["completion"] = { values: completion.values.slice(0, 100) };
  if (completion.total !== undefined) {
    result.total = completion.total;
  }
  if (completion.hasMore !== undefined) {
    result.hasMore = completion.hasMore;
  }
  return { completion: result };
};

/** The `skill://` files of a request's skills, as one more resource source. */
const skillResources = <R>(skills: McpSkills.Skills<R>): Resources<R> => ({
  list: McpSkills.listResources(skills),
  templates: Effect.succeed([McpSkills.template]),
  read: (uri) => McpSkills.readResource(skills, uri),
});

type Era = "legacy" | "modern";

/**
 * One SDK server for one request. Every request advertises the same capabilities whatever the definition holds, so a
 * client sees tools, prompts and resources (with `listChanged`) even when a list is empty, and a listen stream may ask
 * for any of them. Only 2026-07-28 requests get `resources.subscribe`: listen streams serve it, and a stateless
 * 2025-era request has nowhere to deliver updates.
 */
const buildServer = <R>(
  options: Options,
  definition: Definition<R>,
  context: Context.Context<R>,
  era: Era,
  tracking: Effect.Effect<McpCancellations.Cancellation> | undefined,
): SdkMcpServer => {
  const serverOptions: SdkMcpServerOptions = {
    capabilities: {
      tools: { listChanged: true },
      prompts: { listChanged: true },
      resources: era === "modern" ? { listChanged: true, subscribe: true } : { listChanged: true },
      completions: {},
      logging: {},
    },
  };
  if (definition.instructions !== undefined) {
    serverOptions.instructions = definition.instructions;
  }
  const server = new SdkMcpServer({ name: options.name, version: options.version }, serverOptions);
  for (const entry of definition.tools) {
    const config: SdkToolConfig = { inputSchema: passThroughSchema(entry.inputSchema) };
    if (entry.title !== undefined) {
      config.title = entry.title;
    }
    if (entry.description !== undefined) {
      config.description = entry.description;
    }
    if (entry.annotations !== undefined) {
      config.annotations = entry.annotations;
    }
    server.registerTool(entry.name, config, (args, ctx) => runTool(entry, context, args, ctx, tracking));
  }
  const low = server.server;
  if (definition.tools.length === 0) {
    // The SDK installs its tool handlers with the first tool; without one, `tools/list` would not be served at all.
    low.setRequestHandler("tools/list", () => ({ tools: [] }));
    low.setRequestHandler("tools/call", (request) => {
      throw new ProtocolError(-32_602, `Tool ${request.params.name} not found`);
    });
  }
  if (definition.skills !== undefined) {
    McpSkills.attach(server, definition.skills, context);
  }

  const prompts = definition.prompts ?? [];
  const resources = [
    ...(definition.skills === undefined ? [] : [skillResources(definition.skills)]),
    ...(definition.resources ?? []),
  ];
  const all = <S, A>(sources: ReadonlyArray<S>, list: (source: S) => Effect.Effect<ReadonlyArray<A>, never, R>) =>
    Effect.map(Effect.forEach(sources, list, { concurrency: "unbounded" }), (lists) => lists.flat());

  low.setRequestHandler("prompts/list", (_request, ctx) =>
    runRequest(
      context,
      ctx,
      "prompts/list",
      Effect.map(
        all(prompts, (source) => source.list),
        toSdkPrompts,
      ),
    ),
  );
  low.setRequestHandler("prompts/get", (request, ctx) =>
    runRequest(
      context,
      ctx,
      "prompts/get",
      Effect.gen(function* () {
        const { name } = request.params;
        const args = decodePromptArguments(request.params.arguments ?? {}).pipe(Option.getOrElse(() => ({})));
        const found = yield* firstSome(prompts, (source) => source.get(name, args));
        if (Option.isNone(found)) {
          return yield* McpError.invalidParams(`Prompt ${name} not found`);
        }
        return toSdkPrompt(found.value);
      }),
    ),
  );
  // These replace the SDK's resource handlers the Skills extension installed: skill files are one source here.
  low.setRequestHandler("resources/list", (_request, ctx) =>
    runRequest(
      context,
      ctx,
      "resources/list",
      Effect.map(
        all(resources, (source) => source.list),
        toSdkResources,
      ),
    ),
  );
  low.setRequestHandler("resources/templates/list", (_request, ctx) =>
    runRequest(
      context,
      ctx,
      "resources/templates/list",
      Effect.map(
        all(resources, (source) => source.templates),
        toSdkTemplates,
      ),
    ),
  );
  low.setRequestHandler("resources/read", (request, ctx) =>
    runRequest(
      context,
      ctx,
      "resources/read",
      Effect.gen(function* () {
        const { uri } = request.params;
        const found = yield* firstSome(resources, (source) => source.read(uri));
        if (Option.isNone(found)) {
          return yield* McpError.invalidParams(`Resource ${uri} not found`);
        }
        return toSdkContents(found.value);
      }),
    ),
  );
  low.setRequestHandler("completion/complete", (request, ctx) =>
    runRequest(
      context,
      ctx,
      "completion/complete",
      Effect.gen(function* () {
        const { ref, argument } = request.params;
        const completionArgument: McpSchema.CompletionArgument = {
          name: argument.name,
          value: argument.value,
          context: request.params.context?.arguments ?? {},
        };
        const found =
          ref.type === "ref/prompt"
            ? yield* firstSome(prompts, (source) =>
                source.complete === undefined ? Effect.succeedNone : source.complete(ref.name, completionArgument),
              )
            : yield* firstSome(resources, (source) =>
                source.complete === undefined ? Effect.succeedNone : source.complete(ref.uri, completionArgument),
              );
        return toSdkCompletion(Option.getOrElse(found, () => McpSchema.noCompletion));
      }),
    ),
  );
  return server;
};

/** A `subscriptions/listen` request, as far as its filter goes. */
const ListenRequest = Schema.Struct({
  method: Schema.Literal("subscriptions/listen"),
  params: Schema.Struct({
    notifications: Schema.Struct({
      toolsListChanged: Schema.optional(Schema.Boolean),
      promptsListChanged: Schema.optional(Schema.Boolean),
      resourcesListChanged: Schema.optional(Schema.Boolean),
      resourceSubscriptions: Schema.optional(Schema.Array(Schema.String)),
    }),
  }),
});
const decodeListenRequest = Schema.decodeUnknownOption(ListenRequest);

const listenFilterOf = (body: Schema.Json): Option.Option<McpSchema.ListenFilter> =>
  Option.map(decodeListenRequest(body), ({ params: { notifications } }) => ({
    toolsListChanged: notifications.toolsListChanged === true,
    promptsListChanged: notifications.promptsListChanged === true,
    resourcesListChanged: notifications.resourcesListChanged === true,
    resourceSubscriptions: notifications.resourceSubscriptions ?? [],
  }));

const RequestId = Schema.Union([Schema.String, Schema.Finite]);
const ToolCallRequest = Schema.Struct({ id: RequestId, method: Schema.Literal("tools/call") });
const decodeToolCallRequest = Schema.decodeUnknownOption(ToolCallRequest);
const CancelledNotification = Schema.Struct({
  method: Schema.Literal("notifications/cancelled"),
  params: Schema.Struct({ requestId: RequestId }),
});
const decodeCancelledNotification = Schema.decodeUnknownOption(CancelledNotification);

const parseError = HttpServerResponse.jsonUnsafe(
  { jsonrpc: "2.0", id: null, error: { code: -32_700, message: "Parse error: the body is not JSON" } },
  { status: 400 },
);

/**
 * Runs `onListen` with `filter` in its own fiber until the returned function is called, which is how a listener the
 * SDK registers through a callback holds the definition's resources for as long as its stream is open.
 */
const holdWhileListening = <R>(
  context: Context.Context<R>,
  onListen: (filter: McpSchema.ListenFilter) => Effect.Effect<void, never, R | Scope.Scope>,
  filter: McpSchema.ListenFilter,
): (() => void) => {
  const fiber = Effect.runForkWith(context)(Effect.scoped(Effect.andThen(onListen(filter), Effect.never)));
  return () => {
    Effect.runFork(Fiber.interrupt(fiber));
  };
};

/** A bus that runs `onListen` for the lifetime of each listener the SDK subscribes through it. */
const holdingBus = <R>(
  bus: ServerEventBus,
  context: Context.Context<R>,
  onListen: (filter: McpSchema.ListenFilter) => Effect.Effect<void, never, R | Scope.Scope>,
  filter: McpSchema.ListenFilter,
): ServerEventBus => ({
  publish: (event) => bus.publish(event),
  subscribe: (listener) => {
    const unsubscribe = bus.subscribe(listener);
    const release = holdWhileListening(context, onListen, filter);
    let live = true;
    return () => {
      if (live) {
        live = false;
        unsubscribe();
        release();
      }
    };
  },
});

/** A bus that holds `uris` on `notifier` (see `Notifier.holdSubscriptions`) for the lifetime of each listener. */
const subscriptionsBus = (notifier: Notifier, uris: ReadonlyArray<string>): ServerEventBus => ({
  publish: (event) => notifier.bus.publish(event),
  subscribe: (listener) => {
    const unsubscribe = notifier.bus.subscribe(listener);
    const release = notifier.holdSubscriptions(uris);
    return () => {
      unsubscribe();
      release();
    };
  },
});

/** Every list change, as the SDK's bus carries them. */
const allListChanges: ReadonlyArray<ServerEvent> = [
  { kind: "tools_list_changed" },
  { kind: "prompts_list_changed" },
  { kind: "resources_list_changed" },
];

/**
 * A bus that tells each listener it subscribes that every list changed, right after its stream's acknowledgement (the
 * SDK subscribes once the ack is written; the listener drops what its filter did not ask for). A client opens a
 * listen stream again after it dropped, and cannot know what changed meanwhile: this makes it list again. On a first
 * stream it costs one extra listing.
 */
const resyncingBus = (bus: ServerEventBus): ServerEventBus => ({
  publish: (event) => bus.publish(event),
  subscribe: (listener) => {
    const unsubscribe = bus.subscribe(listener);
    for (const event of allListChanges) {
      listener(event);
    }
    return unsubscribe;
  },
});

/** The header a 2025-era client echoes on every request once `initialize` answered it (Streamable HTTP sessions). */
const sessionHeader = "mcp-session-id";

const InitializeRequest = Schema.Struct({ id: RequestId, method: Schema.Literal("initialize") });
const isInitializeRequest = Schema.is(InitializeRequest);

export const make = Effect.fn("McpServer.make")(function* (options: Options) {
  const services = yield* Effect.context<never>();
  // WebCrypto, so callers need not provide it: session and stream IDs only need to be unguessable.
  const random = yield* Effect.service(SecureRandom.SecureRandom).pipe(Effect.provide(SecureRandom.layerWebCrypto));
  const notifier = yield* makeNotifier();
  const keepAliveMillis = options.keepAliveMillis ?? 15_000;
  // 2025-era cancellations of calls running here, by key (see `Definition.clientKey`).
  const { cancel, track } = yield* McpCancellations.make;
  const onerror = (error: Error) => {
    Effect.runForkWith(services)(Effect.logDebug("MCP request rejected", error));
  };

  const serve = <R>(definition: Definition<R>) =>
    Effect.gen(function* () {
      const context = yield* Effect.context<R>();
      const request = yield* HttpServerRequest.HttpServerRequest;
      const target = definition.notifier ?? notifier;
      const bus = target.bus;

      if (McpGetStream.isOpening(request)) {
        const onListen = definition.onListen;
        return McpGetStream.respond(request, {
          bus,
          hold: (filter) => (onListen === undefined ? () => undefined : holdWhileListening(context, onListen, filter)),
          keepAliveMillis,
          streamId: yield* random.uuidV4(),
        });
      }

      // The body is read here so a `subscriptions/listen` request's filter is known before the SDK serves it; the SDK
      // then takes the parsed body instead of reading the request again.
      const parsed = request.method === "POST" ? yield* Effect.option(request.json) : Option.none<Schema.Json>();
      if (request.method === "POST" && Option.isNone(parsed)) {
        return parseError;
      }
      const clientKey = definition.clientKey;
      const session = Headers.get(request.headers, sessionHeader).pipe(Option.getOrElse(() => ""));
      const callKey = (id: string | number) =>
        `${clientKey}\u0000${session}\u0000${Predicate.isString(id) ? "s" : "n"}:${id}`;
      const cancelled = Option.flatMap(parsed, decodeCancelledNotification);
      if (Option.isSome(cancelled)) {
        const key = callKey(cancelled.value.params.requestId);
        const ranHere = yield* cancel(key);
        if (!ranHere && definition.onCancel !== undefined) {
          yield* definition.onCancel(key);
        }
      }
      const call = Option.flatMap(parsed, decodeToolCallRequest);
      const tracking = Option.match(call, { onNone: () => undefined, onSome: ({ id }) => track(callKey(id)) });
      const filter = Option.flatMap(parsed, listenFilterOf);
      const onListen = definition.onListen;
      const handlerBus = Option.match(filter, {
        onNone: () => bus,
        onSome: (listening) => {
          const held = subscriptionsBus(target, listening.resourceSubscriptions);
          return resyncingBus(onListen === undefined ? held : holdingBus(held, context, onListen, listening));
        },
      });

      // A handler per request: its factory closes over this request's definition and context.
      // What spans requests (subscriptions) lives on the notifier's bus, which handlers share.
      const handler = createMcpHandler((ctx) => buildServer(options, definition, context, ctx.era, tracking), {
        legacy: "stateless",
        onerror,
        bus: handlerBus,
        keepAliveMs: keepAliveMillis,
      });
      const response = yield* HttpEffect.fromWebHandler((webRequest) =>
        Option.match(parsed, {
          onNone: () => handler.fetch(webRequest),
          onSome: (parsedBody) => handler.fetch(webRequest, { parsedBody }),
        }),
      );
      // The SDK serves 2025-era requests statelessly, without sessions; agx hub names each client process with a
      // session ID of its own anyway, which the client echoes on every request (and nothing else depends on), so the
      // calls of two processes sharing a credential are told apart.
      return Option.exists(parsed, isInitializeRequest) && response.status === 200
        ? HttpServerResponse.setHeader(response, sessionHeader, yield* random.uuidV4())
        : response;
    });

  return McpServer.of({ notifier, cancel, serve });
});

export const layer = (options: Options) => Layer.effect(McpServer, make(options));
