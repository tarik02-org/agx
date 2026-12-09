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
     * How long a call that needs the user's approval in the web app waits for their decision before it answers the
     * link to come back with instead (`Approvals.ask`); zero answers the link at once.
     */
    readonly approvalWait: Duration.Duration;
  }
>()("@agx-hub/server/ServerConfig") {}
