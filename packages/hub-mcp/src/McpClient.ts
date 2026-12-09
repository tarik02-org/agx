/**
 * One connection to an upstream streamable HTTP MCP server, open for the lifetime of a `Scope`.
 *
 * With `onNotification`, the connection also listens for the server's change notifications: on a 2025-era connection
 * the SDK opens the GET stream after the handshake and the server sends them unsolicited; on a 2026-07-28 connection
 * this module keeps a `subscriptions/listen` stream open for the list changes the server advertises, opening it again
 * when it drops.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Headers from "effect/http/Headers";
import type * as HttpClient from "effect/http/HttpClient";
import type * as McpError from "./McpError.ts";
import type * as McpSchema from "./McpSchema.ts";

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
