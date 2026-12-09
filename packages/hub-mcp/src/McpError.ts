import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as McpSchema from "./McpSchema.ts";

/**
 * Connecting to an upstream server failed: bad URL, unreachable host, HTTP error or failed handshake. The cause is
 * what the SDK (or `URL`) threw.
 */
export class McpConnectError extends Schema.TaggedError<McpConnectError>()("McpConnectError", {
  url: Schema.String,
  /** HTTP status of the failed response, when the server answered. */
  status: Schema.optional(Schema.Finite),
  /** What went wrong, in the SDK's words. */
  description: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `Cannot connect to MCP server ${this.url}${status}`;
  }

  /** The failure for people, with what the SDK said went wrong. */
  get summary(): string {
    return `${this.message}: ${this.description}`;
  }
}

/** The server answered the request with a JSON-RPC error. */
export class JsonRpcError extends Schema.TaggedError<JsonRpcError>()("JsonRpcError", {
  /** JSON-RPC error code, e.g. `-32602` for an unknown tool. */
  code: Schema.Finite,
  /** The error's `message`, as the server sent it. */
  description: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The server answered the request's HTTP exchange with an error status. */
export class HttpStatusError extends Schema.TaggedError<HttpStatusError>()("HttpStatusError", {
  status: Schema.Finite,
  description: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The request got no answer: a closed connection, the SDK's own timeout, or anything else the SDK threw. */
export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
  description: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The server answered with a result that does not decode. */
export class InvalidResult extends Schema.TaggedError<InvalidResult>()("InvalidResult", {
  cause: Schema.instanceOf(Schema.SchemaError),
}) {
  get description(): string {
    return `unexpected result: ${this.cause.message}`;
  }
}

/** The server does not offer what the request needs. */
export class Unsupported extends Schema.TaggedError<Unsupported>()("Unsupported", {
  description: Schema.String,
}) {}

/** How a request to a connected server failed. */
export const ProtocolFailure = Schema.Union([
  JsonRpcError,
  HttpStatusError,
  TransportError,
  InvalidResult,
  Unsupported,
]);
export type ProtocolFailure = typeof ProtocolFailure.Type;

/**
 * A request to a connected server failed outside the tool itself; `reason` says how. Only a JSON-RPC error carries a
 * `code`: it is the server's own answer, while without one the connection itself may be gone.
 */
export class McpProtocolError extends Schema.TaggedError<McpProtocolError>()("McpProtocolError", {
  method: Schema.String,
  reason: ProtocolFailure,
}) {
  /** JSON-RPC error code, e.g. `-32602` for an unknown tool. */
  get code(): number | undefined {
    return Predicate.isTagged(this.reason, "JsonRpcError") ? this.reason.code : undefined;
  }

  /** HTTP status of the failed response. */
  get status(): number | undefined {
    return Predicate.isTagged(this.reason, "HttpStatusError") ? this.reason.status : undefined;
  }

  /** What went wrong, for people: the server's or the SDK's words, or agx hub's own account. */
  get description(): string {
    return this.reason.description;
  }

  // A JSON-RPC error's message is the server's answer to the request, so it is part of this one.
  override get message(): string {
    const reason = this.reason;
    return Predicate.isTagged(reason, "JsonRpcError")
      ? `MCP ${this.method} failed [${reason.code}]: ${reason.description}`
      : `MCP ${this.method} failed`;
  }

  /** The failure for people, with what the server or the SDK said went wrong. */
  get summary(): string {
    const code = this.code === undefined ? "" : ` [${this.code}]`;
    return `MCP ${this.method} failed${code}: ${this.description}`;
  }
}

/**
 * A tool ran and reported failure (`isError: true`). On the client it carries the upstream
 * result; a server tool handler fails with it to answer an error result to the caller.
 */
export class McpToolError extends Schema.TaggedError<McpToolError>()("McpToolError", {
  tool: Schema.String,
  content: Schema.Array(McpSchema.ContentBlock),
  structuredContent: Schema.optional(Schema.Unknown),
}) {
  override get message(): string {
    const texts = this.content.flatMap((block) =>
      block.type === "text" && Predicate.isString(block["text"]) ? [block["text"]] : [],
    );
    return texts.length === 0 ? `Tool ${this.tool} failed` : texts.join("\n");
  }
}

/** A tool error whose content is one text block. */
export const toolError = (tool: string, text: string): McpToolError =>
  new McpToolError({ tool, content: [McpSchema.text(text)] });

/**
 * A request agx hub's server answers with a JSON-RPC error rather than a result: an unknown prompt or resource
 * (`-32602`, invalid params), or an upstream server that failed behind it (`-32603`, internal error).
 */
export class McpRequestError extends Schema.TaggedError<McpRequestError>()("McpRequestError", {
  code: Schema.Finite,
  description: Schema.String,
}) {
  override get message(): string {
    return this.description;
  }
}

/** JSON-RPC `-32602`: the request names something that is not there. */
export const invalidParams = (description: string): McpRequestError =>
  new McpRequestError({ code: -32_602, description });

/** JSON-RPC `-32603`: the request was fine, answering it failed. */
export const internalError = (description: string): McpRequestError =>
  new McpRequestError({ code: -32_603, description });

/** A request to an upstream server did not finish in time; it was cancelled. */
export class McpTimeoutError extends Schema.TaggedError<McpTimeoutError>()("McpTimeoutError", {
  method: Schema.String,
  millis: Schema.Finite,
}) {
  override get message(): string {
    return `MCP ${this.method} did not finish within ${Math.round(this.millis / 1000)} seconds and was cancelled`;
  }
}
