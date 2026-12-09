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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as McpError from "./McpError.ts";
import * as McpFetch from "./McpFetch.ts";
import * as McpLogs from "./McpLogs.ts";
import * as McpSchema from "./McpSchema.ts";
import { McpClient, Notification } from "./McpClient.ts";
import { McpHttp } from "./McpHttp.ts";
import type { CallOptions, Options } from "./McpClient.ts";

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

/** Sorts what the SDK threw for a request into how the request failed. */
const sdkFailure = (cause: unknown): McpError.ProtocolFailure => {
  const description = describe(cause);
  if (isProtocolError(cause)) {
    return new McpError.JsonRpcError({ code: cause.code, description, cause });
  }
  if (isSdkHttpError(cause)) {
    return new McpError.HttpStatusError({ status: cause.status, description, cause });
  }
  return new McpError.TransportError({ description, cause });
};

const protocolError = (method: string) => (cause: unknown) =>
  new McpError.McpProtocolError({ method, reason: sdkFailure(cause) });

// The SDK validates results with its own schemas; decoding gives agx hub its typed view.
const decode = <S extends Schema.Decoder<unknown>>(method: string, schema: S) => {
  const decodeResult = Schema.decodeUnknownEffect(schema);
  return <Raw>(raw: Raw): Effect.Effect<S["Type"], McpError.McpProtocolError, S["DecodingServices"]> =>
    decodeResult(raw).pipe(
      Effect.mapError(
        (cause) => new McpError.McpProtocolError({ method, reason: new McpError.InvalidResult({ cause }) }),
      ),
    );
};

const decodeCallToolResult = decode("tools/call", McpSchema.CallToolResult);
const decodeGetPromptResult = decode("prompts/get", McpSchema.GetPromptResult);
const decodeReadResourceResult = decode("resources/read", McpSchema.ReadResourceResult);
const decodeCompleteResult = decode("completion/complete", McpSchema.CompleteResult);
const decodeVerifiedSkillFile = decode("resources/read", McpSchema.VerifiedSkillFile);

const LogParams = Schema.Struct({
  level: McpSchema.LoggingLevel,
  logger: Schema.optional(Schema.String),
  data: Schema.Unknown,
});
const decodeLogParams = Schema.decodeUnknownOption(LogParams);

/** How long to wait before opening a listen stream again after it dropped or failed to open. */
const relisten = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]);

/**
 * Connects to `options.url` and keeps the connection until the scope closes. All HTTP goes through `McpHttp` (see
 * `McpFetch`), with what the caller piped onto it: its credentials and headers.
 */
export const makeMcpClient = Effect.fn("makeMcpClient")(function* (options: Options) {
  const url = options.url.toString();
  const connectError = (cause: unknown) =>
    new McpError.McpConnectError({
      url,
      status: isSdkHttpError(cause) ? cause.status : undefined,
      description: describe(cause),
      cause,
    });

  const target = yield* Effect.try({ try: () => new URL(url), catch: connectError });
  const http = yield* McpHttp;
  const services = yield* Effect.context<never>();

  // The calls in flight, by the tag their POST carries (`McpFetch.routeHeader`). A plain map: the SDK reads it
  // synchronously in its notification handler and the fetch adapter, and only this module's acquire/release around a
  // call changes it.
  const inFlight = new Map<string, McpLogs.InFlight>();
  let lastTag = 0;
  // A call's log messages come on its response stream, and go to it alone (none to the SDK's handler below).
  const route: McpFetch.Route = (tag, body) => McpLogs.routeLogs(inFlight.get(tag)?.onLog ?? (() => Effect.void))(body);
  const fetch = McpFetch.fromHttpClient(http, services, route);

  const transport = new StreamableHTTPClientTransport(target, {
    fetch,
  });
  const elicitation = options.elicitation;
  const clientOptions: ClientOptions = { versionNegotiation: { mode: options.versionNegotiation ?? "auto" } };
  if (elicitation !== undefined) {
    clientOptions.capabilities = { elicitation: options.elicitUrl === true ? { form: {}, url: {} } : { form: {} } };
  }
  const client = new Client(options.clientInfo ?? defaultClientInfo, clientOptions);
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
      Effect.runForkWith(services)(onNotification(notification));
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
        Effect.runForkWith(services)(listener(params));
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
          Effect.runForkWith(services)(onProgress(progress));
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
    const result = yield* decodeCallToolResult(raw);
    if (result.isError === true) {
      return yield* new McpError.McpToolError({
        tool: name,
        content: result.content,
        structuredContent: result.structuredContent,
      });
    }
    return result;
  });

  const getPrompt = Effect.fn("McpClient.getPrompt")(function* (name: string, args?: Readonly<Record<string, string>>) {
    const raw = yield* request("prompts/get", (signal) =>
      client.getPrompt(args === undefined ? { name } : { name, arguments: { ...args } }, { signal }),
    );
    return yield* decodeGetPromptResult(raw);
  });

  const readResource = Effect.fn("McpClient.readResource")(function* (uri: string) {
    const raw = yield* request("resources/read", (signal) => client.readResource({ uri }, { signal }));
    const result = yield* decodeReadResourceResult(raw);
    return result.contents;
  });

  const supportsSubscriptions = capabilities?.resources?.subscribe === true;
  const subscribeResource = Effect.fn("McpClient.subscribeResource")(function* (
    uri: string,
  ): Effect.fn.Return<void, McpError.McpProtocolError, Scope.Scope> {
    if (!supportsSubscriptions) {
      return yield* new McpError.McpProtocolError({
        method: "resources/subscribe",
        reason: new McpError.Unsupported({ description: "the server does not offer resource subscriptions" }),
      });
    }
    if (modern) {
      return yield* listen({ resourceSubscriptions: [uri] });
    }
    yield* Effect.acquireRelease(
      request("resources/subscribe", (signal) => client.subscribeResource({ uri }, { signal })),
      () => request("resources/unsubscribe", () => client.unsubscribeResource({ uri })).pipe(Effect.ignore),
    );
  });

  const complete = Effect.fn("McpClient.complete")(function* (
    ref: McpSchema.CompletionRef,
    argument: McpSchema.CompletionArgument,
  ) {
    const sdkRef = McpSchema.matchCompletionRef<McpSchema.CompletionRef>(ref, {
      prompt: (name) => ({ type: "ref/prompt", name }),
      resource: (uri) => ({ type: "ref/resource", uri }),
    });
    const raw = yield* request("completion/complete", (signal) =>
      client.complete(
        {
          ref: sdkRef,
          argument: { name: argument.name, value: argument.value },
          context: { arguments: { ...argument.context } },
        },
        { signal },
      ),
    );
    const result = yield* decodeCompleteResult(raw);
    return result.completion;
  });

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
    return yield* decodeVerifiedSkillFile(file);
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
