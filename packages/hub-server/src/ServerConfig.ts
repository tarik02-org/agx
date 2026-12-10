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
  }
>()("@agx-hub/server/ServerConfig") {}
