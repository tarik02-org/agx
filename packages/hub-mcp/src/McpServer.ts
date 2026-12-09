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
import type { ServerEventBus } from "@modelcontextprotocol/server";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as HttpServerError from "effect/http/HttpServerError";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as McpError from "./McpError.ts";
import * as McpSchema from "./McpSchema.ts";
import type * as McpSkills from "./McpSkills.ts";

/** What a user answered in a form elicitation: a value per property of its schema. */
export const ElicitedContent = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Array(Schema.String)]),
);
export type ElicitedContent = typeof ElicitedContent.Type;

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
 * The tool results of `schema`: one holding a value, encoded through `schema`, as structured content, and as its JSON
 * for clients that read only text.
 */
export const jsonResult = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const encode = Schema.encodeEffect(schema);
  const encodeJson = Schema.encodeEffect(Schema.fromJsonString(schema));
  return (value: S["Type"]): Effect.Effect<McpSchema.CallToolResult, Schema.SchemaError> =>
    Effect.map(Effect.all([encode(value), encodeJson(value)]), ([structuredContent, text]) => ({
      content: [McpSchema.text(text)],
      structuredContent,
    }));
};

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
