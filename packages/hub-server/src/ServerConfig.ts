import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";

export class ServerConfig extends Context.Service<
  ServerConfig,
  {
    readonly host: string;
    readonly port: number;
    readonly version: string;
    /** How long the MCP server instructions may be, in UTF-16 code units (see `ServerInstructions`). */
    readonly instructionsBudget: number;
    /**
     * How long a tool call waits inline before detaching into a background call (`BackgroundCalls`): bounds both
     * waiting for web-app approval (`pending_approval`) and long-running tool execution (`running`). Zero detaches
     * approval-held calls at once without waiting.
     */
    readonly backgroundAfter: Duration.Duration;
    /** Maximum active (`running` or `pending_approval`) background calls per session (`mcp_contexts` row). */
    readonly backgroundMaxConcurrentPerSession: number;
    /** Maximum active (`running` or `pending_approval`) background calls across all sessions of one user. */
    readonly backgroundMaxConcurrentPerUser: number;
    /** Maximum UTF-8 byte length of a stored background call result JSON before truncation. */
    readonly backgroundMaxResultBytes: number;
    /** Maximum UTF-8 byte length of an outbound webhook JSON payload before truncation. */
    readonly backgroundMaxWebhookBytes: number;
    /** Maximum webhook watches registered on a single background call. */
    readonly backgroundMaxWatchesPerCall: number;
  }
>()("@agx-hub/server/ServerConfig") {}
