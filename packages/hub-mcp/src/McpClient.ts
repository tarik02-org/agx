/**
 * One connection to an upstream streamable HTTP MCP server, open for the lifetime of a `Scope`.
 *
 * With `onNotification`, the connection also listens for the server's change notifications: on a 2025-era connection
 * the SDK opens the GET stream after the handshake and the server sends them unsolicited; on a 2026-07-28 connection
 * this module keeps a `subscriptions/listen` stream open for the list changes the server advertises, opening it again
 * when it drops.
 */
import type {
  CallToolRequestParams,
  ClientOptions,
  McpSubscription,
  RequestOptions,
  SubscriptionFilter,
} from "@modelcontextprotocol/client";
import {
  Client,
  LOG_LEVEL_META_KEY,
  ProtocolError,
  SdkError,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as McpError from "./McpError.ts";
import * as McpFetch from "./McpFetch.ts";
import * as McpLogs from "./McpLogs.ts";
import * as McpSchema from "./McpSchema.ts";

/** A change the server announced: one of its lists, or one resource a subscription covers. */
export type Notification = Data.TaggedEnum<{
  ListChanged: { readonly list: "tools" | "prompts" | "resources" };
  ResourceUpdated: { readonly uri: string };
}>;
export const Notification = Data.taggedEnum<Notification>();

/** What a call reports while it runs, besides its result. */
export interface CallOptions {
  /** Asks the server for progress (sends a progress token) and receives it. */
  readonly onProgress?: ((progress: McpSchema.Progress) => Effect.Effect<void>) | undefined;
  /**
   * Receives the call's log messages: those the server sends on the call's response stream, and those it sends
   * unrelated to any request while every call in flight on the connection has the same `logOwner` (see `McpLogs`).
   */
  readonly onLog?: ((message: McpSchema.LogMessage) => Effect.Effect<void>) | undefined;
  /**
   * Who the call runs for (a user ID, say). A log message that names no request reaches the calls in flight only when
   * they all have the same owner; a call without one gets none of them, even alone.
   */
  readonly logOwner?: string | undefined;
  /** How long the call may take; it is cancelled after that and fails with `McpTimeoutError`. Default 60 seconds. */
  readonly timeout?: Duration.Input | undefined;
}

export class McpClient extends Context.Service<
  McpClient,
  {
    readonly url: string;
    /** The protocol revision agreed in the handshake, e.g. `2026-07-28`. */
    readonly protocolVersion: string | undefined;
    /** The server's usage instructions, if it sent any. */
    readonly instructions: string | undefined;
    /** Every tool, across all pages. */
    readonly listTools: Effect.Effect<ReadonlyArray<McpSchema.Tool>, McpError.McpProtocolError>;
    /**
     * Calls a tool; a result with `isError: true` fails with `McpToolError`. Interrupting the effect cancels the call
     * on the server (`notifications/cancelled` on a 2025-era connection, closing the request's stream on 2026-07-28).
     */
    readonly callTool: (
      name: string,
      args?: McpSchema.ToolArguments,
      options?: CallOptions,
    ) => Effect.Effect<
      McpSchema.CallToolResult,
      McpError.McpProtocolError | McpError.McpToolError | McpError.McpTimeoutError
    >;
    /** Every prompt, across all pages; none when the server has no prompts. */
    readonly listPrompts: Effect.Effect<ReadonlyArray<McpSchema.Prompt>, McpError.McpProtocolError>;
    /** One prompt, filled in with `args`. */
    readonly getPrompt: (
      name: string,
      args?: Readonly<Record<string, string>>,
    ) => Effect.Effect<McpSchema.GetPromptResult, McpError.McpProtocolError>;
    /** Every resource, across all pages; none when the server has no resources. */
    readonly listResources: Effect.Effect<ReadonlyArray<McpSchema.Resource>, McpError.McpProtocolError>;
    /** Every resource template, across all pages. */
    readonly listResourceTemplates: Effect.Effect<ReadonlyArray<McpSchema.ResourceTemplate>, McpError.McpProtocolError>;
    /** The contents of one resource. */
    readonly readResource: (
      uri: string,
    ) => Effect.Effect<ReadonlyArray<McpSchema.ResourceContents>, McpError.McpProtocolError>;
    /** Whether the server lets clients subscribe to resource updates. */
    readonly supportsSubscriptions: boolean;
    /**
     * Subscribes to updates of `uri` until the scope closes; they arrive at `onNotification` as `ResourceUpdated`.
     * `resources/subscribe` on a 2025-era connection, a listen stream for the URI on 2026-07-28.
     */
    readonly subscribeResource: (uri: string) => Effect.Effect<void, McpError.McpProtocolError, Scope.Scope>;
    /** `completion/complete`: suggestions for an argument of a prompt or resource template. */
    readonly complete: (
      ref: McpSchema.CompletionRef,
      argument: McpSchema.CompletionArgument,
    ) => Effect.Effect<McpSchema.Completion, McpError.McpProtocolError>;
    /** Whether the server declared the Skills extension. */
    readonly supportsSkills: boolean;
    /** `skills/list`: the first page of skill entries. */
    readonly listSkills: Effect.Effect<ReadonlyArray<McpSchema.SkillEntry>, McpError.McpProtocolError>;
    /** `skills/get`, then reads a file of that skill (`SKILL.md` by default) and verifies it against the entry. */
    readonly readSkill: (
      skillUri: string,
      path?: string,
    ) => Effect.Effect<McpSchema.VerifiedSkillFile, McpError.McpProtocolError>;
  }
>()("@agx-hub/mcp/McpClient") {}

export interface Options {
  readonly url: string | URL;
  /** Sent on every request, e.g. a static `Authorization` header. */
  readonly headers?: Headers.Input | undefined;
  /**
   * Applied to the `HttpClient` from the context before the SDK uses it. This is the seam for
   * credentials that change per request (OAuth bearer tokens, refresh on 401): add them with
   * `HttpClient.mapRequestEffect` and friends.
   */
  readonly transformClient?: ((client: HttpClient.HttpClient) => HttpClient.HttpClient) | undefined;
  /**
   * Answers the server's form elicitations; with it the client declares the `elicitation` capability. On the
   * 2026-07-28 revision the SDK asks it for each elicitation a call's `input_required` result carries and retries.
   */
  readonly elicitation?: ((request: ElicitationRequest) => Effect.Effect<ElicitationAnswer>) | undefined;
  /** Also declare URL-mode elicitations (`elicitation.url`); `elicitation` then gets requests with a `url`. */
  readonly elicitUrl?: boolean | undefined;
  /** Receives the server's change notifications; with it the connection listens for them (see the module docs). */
  readonly onNotification?: ((notification: Notification) => Effect.Effect<void>) | undefined;
  /** How agx hub introduces itself in the handshake. */
  readonly clientInfo?: { readonly name: string; readonly version: string } | undefined;
  /**
   * `auto` (default) probes for the 2026-07-28 revision and falls back to the 2025 handshake;
   * `legacy` always uses the 2025 handshake.
   */
  readonly versionNegotiation?: "auto" | "legacy" | undefined;
}

/** An elicitation a server asked the user: a form, or a URL to open (`url` set, `requestedSchema` empty). */
export interface ElicitationRequest {
  readonly message: string;
  readonly requestedSchema: McpSchema.JsonSchemaObject;
  readonly url?: string | undefined;
}

export interface ElicitationAnswer {
  readonly action: "accept" | "decline" | "cancel";
  // mutable arrays: the SDK's result type takes `string[]`
  readonly content?: Readonly<Record<string, string | number | boolean | Array<string>>> | undefined;
}

const defaultClientInfo = { name: "agx-hub", version: "0.0.0" };

/** The call timeout when the caller sets none: the SDK's own default. */
export const defaultCallTimeout = Duration.seconds(60);

// Named guards over the SDK's error classes; their `isInstance` checks a brand, so they hold
// across duplicated SDK copies.
const isProtocolError = (cause: unknown): cause is ProtocolError => ProtocolError.isInstance(cause);
const isSdkHttpError = (cause: unknown): cause is SdkHttpError => SdkHttpError.isInstance(cause);
const isSdkError = (cause: unknown): cause is SdkError => SdkError.isInstance(cause);

const describe = (cause: unknown): string => {
  if (isSdkError(cause)) {
    return `${cause.code}: ${cause.message}`;
  }
  return cause instanceof Error ? cause.message : "unknown error";
};

const protocolError = (method: string) => (cause: unknown) =>
  new McpError.McpProtocolError({
    method,
    code: isProtocolError(cause) ? cause.code : undefined,
    status: isSdkHttpError(cause) ? cause.status : undefined,
    description: describe(cause),
    cause,
  });

// The SDK validates results with its own schemas; decoding gives agx hub its typed view.
const decode =
  <S extends Schema.Decoder<unknown>>(method: string, schema: S) =>
  <Raw>(raw: Raw): Effect.Effect<S["Type"], McpError.McpProtocolError, S["DecodingServices"]> =>
    Schema.decodeUnknownEffect(schema)(raw).pipe(
      Effect.mapError(
        (cause) => new McpError.McpProtocolError({ method, description: `unexpected result: ${cause.message}`, cause }),
      ),
    );

const LogParams = Schema.Struct({
  level: McpSchema.LoggingLevel,
  logger: Schema.optional(Schema.String),
  data: Schema.Unknown,
});
const decodeLogParams = Schema.decodeUnknownOption(LogParams);

/** How long to wait before opening a listen stream again after it dropped or failed to open. */
const relisten = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]);

/**
 * Connects to `options.url` and keeps the connection until the scope closes. All HTTP goes
 * through the `HttpClient` in the context (see `McpFetch`).
 */
export const make = Effect.fn("McpClient.make")(function* (options: Options) {
  const url = options.url.toString();
  const connectError = (cause: unknown) =>
    new McpError.McpConnectError({
      url,
      status: isSdkHttpError(cause) ? cause.status : undefined,
      description: describe(cause),
      cause,
    });

  const target = yield* Effect.try({ try: () => new URL(url), catch: connectError });
  const base = yield* HttpClient.HttpClient;
  const headers = options.headers;
  const withHeaders = headers === undefined ? base : HttpClient.mapRequest(base, HttpClientRequest.setHeaders(headers));
  const services = yield* Effect.context<never>();

  // The calls in flight, by the tag their POST carries (`McpFetch.routeHeader`). A plain map: the SDK reads it
  // synchronously in its notification handler and the fetch adapter, and only this module's acquire/release around a
  // call changes it.
  const inFlight = new Map<string, McpLogs.InFlight>();
  let lastTag = 0;
  // A call's log messages come on its response stream, and go to it alone (none to the SDK's handler below).
  const route: McpFetch.Route = (tag, body) => McpLogs.routeLogs(inFlight.get(tag)?.onLog ?? (() => Effect.void))(body);
  const fetch =
    options.transformClient === undefined
      ? McpFetch.fromHttpClient(withHeaders, services, route)
      : McpFetch.fromHttpClient(options.transformClient(withHeaders), services, route);

  const transport = new StreamableHTTPClientTransport(target, {
    fetch,
  });
  const elicitation = options.elicitation;
  const clientOptions: ClientOptions = { versionNegotiation: { mode: options.versionNegotiation ?? "auto" } };
  if (elicitation !== undefined) {
    clientOptions.capabilities = { elicitation: options.elicitUrl === true ? { form: {}, url: {} } : { form: {} } };
  }
  const client = new Client(options.clientInfo ?? defaultClientInfo, clientOptions);
  const runFork = Effect.runForkWith(services);
  if (elicitation !== undefined) {
    client.setRequestHandler("elicitation/create", (request) => {
      const params = request.params;
      const requestedSchema: McpSchema.JsonSchemaObject = "requestedSchema" in params ? params.requestedSchema : {};
      const url = "url" in params ? params.url : undefined;
      return Effect.runPromiseWith(services)(
        elicitation({ message: params.message, requestedSchema, url }).pipe(
          Effect.map((answer) =>
            answer.content === undefined
              ? { action: answer.action }
              : { action: answer.action, content: { ...answer.content } },
          ),
        ),
      );
    });
  }

  const onNotification = options.onNotification;
  if (onNotification !== undefined) {
    const announce = (notification: Notification) => {
      runFork(onNotification(notification));
    };
    client.setNotificationHandler("notifications/tools/list_changed", () =>
      announce(Notification.ListChanged({ list: "tools" })),
    );
    client.setNotificationHandler("notifications/prompts/list_changed", () =>
      announce(Notification.ListChanged({ list: "prompts" })),
    );
    client.setNotificationHandler("notifications/resources/list_changed", () =>
      announce(Notification.ListChanged({ list: "resources" })),
    );
    client.setNotificationHandler("notifications/resources/updated", (notification) =>
      announce(Notification.ResourceUpdated({ uri: notification.params.uri })),
    );
  }

  // Log messages that came on no call's stream (see `McpLogs`).
  client.setNotificationHandler("notifications/message", (notification) => {
    const listeners = McpLogs.unrelatedListeners([...inFlight.values()]);
    Option.map(decodeLogParams(notification.params), (params) => {
      for (const listener of listeners) {
        runFork(listener(params));
      }
    });
  });

  // Closing a dead connection may reject; the connection is gone either way.
  const close = Effect.tryPromise({ try: () => client.close(), catch: protocolError("close") }).pipe(Effect.ignore);

  yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => client.connect(transport), catch: connectError }).pipe(Effect.onError(() => close)),
    () => close,
  );

  const protocolVersion = client.getNegotiatedProtocolVersion();
  const modern = protocolVersion !== undefined && protocolVersion >= "2026-07-28";
  const capabilities = client.getServerCapabilities();

  /** Keeps a listen stream with `filter` open until the scope closes, opening it again whenever it drops. */
  const listen = (filter: SubscriptionFilter) => {
    const open = Effect.acquireRelease(
      Effect.tryPromise({
        try: (): Promise<McpSubscription> => client.listen(filter),
        catch: protocolError("subscriptions/listen"),
      }),
      (subscription) =>
        Effect.tryPromise({ try: () => subscription.close(), catch: protocolError("subscriptions/listen") }).pipe(
          Effect.ignore,
        ),
    );
    const once = open.pipe(
      Effect.flatMap((subscription) =>
        Effect.tryPromise({ try: () => subscription.closed, catch: protocolError("subscriptions/listen") }),
      ),
      Effect.scoped,
      Effect.catchTag("McpProtocolError", (error) =>
        Effect.logDebug("Listening to an MCP server failed", error).pipe(Effect.as("failed" as const)),
      ),
    );
    return once.pipe(Effect.repeat(relisten), Effect.forkScoped, Effect.asVoid);
  };

  if (onNotification !== undefined && modern) {
    const filter: SubscriptionFilter = {};
    if (capabilities?.tools?.listChanged === true) {
      filter.toolsListChanged = true;
    }
    if (capabilities?.prompts?.listChanged === true) {
      filter.promptsListChanged = true;
    }
    if (capabilities?.resources?.listChanged === true) {
      filter.resourcesListChanged = true;
    }
    if (Object.keys(filter).length > 0) {
      yield* listen(filter);
    }
  }
  if (!modern && capabilities?.logging !== undefined) {
    // 2025-era servers send log messages from this level up; 2026-07-28 ones are asked per call (see `callTool`).
    yield* Effect.tryPromise({
      try: () => client.setLoggingLevel("debug"),
      catch: protocolError("logging/setLevel"),
    }).pipe(Effect.ignore);
  }

  const request = <A>(method: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: protocolError(method) });

  // Without a cursor the SDK walks every page (up to its `listMaxPages`, 64) and caches the
  // aggregate until the server sends `list_changed`; a server that exceeds the cap fails with
  // `LIST_PAGINATION_EXCEEDED`.
  const list = <Raw, S extends Schema.Decoder<unknown>, A>(
    method: string,
    run: (signal: AbortSignal) => Promise<Raw>,
    schema: S,
    items: (page: S["Type"]) => A,
  ) =>
    request(method, run).pipe(
      Effect.flatMap(decode(method, schema)),
      Effect.map(items),
      Effect.withSpan(`McpClient ${method}`, { attributes: { url } }),
    );

  const listTools = list(
    "tools/list",
    (signal) => client.listTools(undefined, { signal }),
    McpSchema.ToolsPage,
    (page) => page.tools,
  );
  const listPrompts = list(
    "prompts/list",
    (signal) => client.listPrompts(undefined, { signal }),
    McpSchema.PromptsPage,
    (page) => page.prompts,
  );
  const listResources = list(
    "resources/list",
    (signal) => client.listResources(undefined, { signal }),
    McpSchema.ResourcesPage,
    (page) => page.resources,
  );
  const listResourceTemplates = list(
    "resources/templates/list",
    (signal) => client.listResourceTemplates(undefined, { signal }),
    McpSchema.ResourceTemplatesPage,
    (page) => page.resourceTemplates,
  );

  const callTool = Effect.fn("McpClient.callTool")(function* (
    name: string,
    args?: McpSchema.ToolArguments,
    callOptions: CallOptions = {},
  ) {
    const onLog = callOptions.onLog;
    // A 2026-07-28 server sends log messages only for requests that name a level.
    const params: CallToolRequestParams =
      onLog !== undefined && modern ? { name, _meta: { [LOG_LEVEL_META_KEY]: "debug" } } : { name };
    if (args !== undefined) {
      params.arguments = { ...args };
    }
    const timeout = Duration.fromInputUnsafe(callOptions.timeout ?? defaultCallTimeout);
    const onProgress = callOptions.onProgress;
    const run = (tag: string) => (signal: AbortSignal) => {
      // agx hub times the call out itself (below); the SDK's own timer only backs it up. The tag goes on every POST of
      // the call (the SDK repeats it on the retries of a 2026-07-28 `input_required` flow).
      const requestOptions: RequestOptions = {
        signal,
        timeout: Duration.toMillis(timeout) + 5000,
        headers: { [McpFetch.routeHeader]: tag },
      };
      if (onProgress !== undefined) {
        requestOptions.onprogress = (progress) => {
          runFork(onProgress(progress));
        };
        requestOptions.resetTimeoutOnProgress = true;
      }
      return client.callTool(params, requestOptions);
    };
    const call = (tag: string) =>
      request("tools/call", run(tag)).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.fail(new McpError.McpTimeoutError({ method: "tools/call", millis: Duration.toMillis(timeout) })),
        }),
      );
    const tracked = Effect.acquireUseRelease(
      Effect.sync(() => {
        lastTag += 1;
        const tag = String(lastTag);
        inFlight.set(tag, { owner: callOptions.logOwner, onLog });
        return tag;
      }),
      call,
      (tag) => Effect.sync(() => inFlight.delete(tag)),
    );
    const raw = yield* tracked;
    const result = yield* decode("tools/call", McpSchema.CallToolResult)(raw);
    if (result.isError === true) {
      return yield* new McpError.McpToolError({
        tool: name,
        content: result.content,
        structuredContent: result.structuredContent,
      });
    }
    return result;
  });

  const getPrompt = (name: string, args?: Readonly<Record<string, string>>) =>
    request("prompts/get", (signal) =>
      client.getPrompt(args === undefined ? { name } : { name, arguments: { ...args } }, { signal }),
    ).pipe(Effect.flatMap(decode("prompts/get", McpSchema.GetPromptResult)));

  const readResource = (uri: string) =>
    request("resources/read", (signal) => client.readResource({ uri }, { signal })).pipe(
      Effect.flatMap(decode("resources/read", McpSchema.ReadResourceResult)),
      Effect.map((result) => result.contents),
    );

  const supportsSubscriptions = capabilities?.resources?.subscribe === true;
  const subscribeResource = (uri: string): Effect.Effect<void, McpError.McpProtocolError, Scope.Scope> => {
    if (!supportsSubscriptions) {
      return Effect.fail(
        new McpError.McpProtocolError({
          method: "resources/subscribe",
          description: "the server does not offer resource subscriptions",
          cause: undefined,
        }),
      );
    }
    if (modern) {
      return listen({ resourceSubscriptions: [uri] });
    }
    return Effect.acquireRelease(
      request("resources/subscribe", (signal) => client.subscribeResource({ uri }, { signal })),
      () => request("resources/unsubscribe", () => client.unsubscribeResource({ uri })).pipe(Effect.ignore),
    ).pipe(Effect.asVoid);
  };

  const complete = (ref: McpSchema.CompletionRef, argument: McpSchema.CompletionArgument) =>
    request("completion/complete", (signal) =>
      client.complete(
        {
          ref:
            ref.type === "ref/prompt" ? { type: "ref/prompt", name: ref.name } : { type: "ref/resource", uri: ref.uri },
          argument: { name: argument.name, value: argument.value },
          context: { arguments: { ...argument.context } },
        },
        { signal },
      ),
    ).pipe(
      Effect.flatMap(decode("completion/complete", McpSchema.CompleteResult)),
      Effect.map((result) => result.completion),
    );

  const skills = new SkillsClient(client);
  const listSkills = list(
    "skills/list",
    (signal) => skills.list(undefined, { signal }),
    McpSchema.SkillListing,
    (page) => page.skills,
  );
  const readSkill = Effect.fn("McpClient.readSkill")(function* (skillUri: string, path?: string) {
    const { skill } = yield* request("skills/get", (signal) => skills.get(skillUri, { signal }));
    const file = yield* request("resources/read", (signal) => skills.read(skill, path, { signal }));
    return yield* decode("resources/read", McpSchema.VerifiedSkillFile)(file);
  });

  return McpClient.of({
    url,
    protocolVersion,
    instructions: client.getInstructions(),
    listTools,
    callTool,
    listPrompts,
    getPrompt,
    listResources,
    listResourceTemplates,
    readResource,
    supportsSubscriptions,
    subscribeResource,
    complete,
    supportsSkills: skills.supported,
    listSkills,
    readSkill,
  });
});
