import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as McpSchema from "./McpSchema.ts";

/** Connecting to an upstream server failed: bad URL, unreachable host, HTTP error or failed handshake. */
export class McpConnectError extends Schema.TaggedError<McpConnectError>()("McpConnectError", {
  url: Schema.String,
  /** HTTP status of the failed response, when the server answered. */
  status: Schema.optional(Schema.Finite),
  description: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `Cannot connect to MCP server ${this.url}${status}: ${this.description}`;
  }
}

/**
 * A request to a connected server failed outside the tool itself: a JSON-RPC error (`code`),
 * an HTTP error (`status`), a closed connection, a timeout, or a result that does not decode.
 */
export class McpProtocolError extends Schema.TaggedError<McpProtocolError>()("McpProtocolError", {
  method: Schema.String,
  /** JSON-RPC error code, e.g. `-32602` for an unknown tool. */
  code: Schema.optional(Schema.Finite),
  status: Schema.optional(Schema.Finite),
  description: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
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
