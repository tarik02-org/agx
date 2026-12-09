import * as Context from "effect/Context";
import type * as HttpClient from "effect/http/HttpClient";

/**
 * The `HttpClient` every request to an upstream MCP server and its authorization server goes through: `McpClient`'s
 * connections and `McpOAuth`'s steps. Callers add what one connection sends (credentials, headers) by piping
 * middleware onto it, `Effect.updateService(McpHttp, HttpClient.mapRequest(…))`.
 */
export class McpHttp extends Context.Service<McpHttp, HttpClient.HttpClient>()("@agx-hub/mcp/McpHttp") {}
