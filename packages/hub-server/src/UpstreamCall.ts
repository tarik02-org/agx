/**
 * Calling an upstream tool for a connection.
 *
 * Calls forward the client's progress requests and log messages (see `McpLogs` for which call a log message reaches),
 * are cancelled upstream when the client cancels them, and time out after the server's `callTimeoutSeconds`.
 *
 * Every call goes through the server's effective policy (`allow`, `ask`, `block`: the strictest of its own and the
 * applying rules' tightenings, `Selection.Entry.policy`) and into the audit log. `ask` asks the user through an
 * elicitation when the harness can answer one; otherwise the call waits for the user to decide in the web app, and
 * fails with the link only when no decision comes in time, the approval then letting the next identical call through
 * (`Approvals.ask`). Either way the user may allow the tool for the session instead.
 */
import type * as Session from "@agx-hub/domain/Session";
import type * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Approvals from "./Approvals.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as UpstreamPool from "./UpstreamPool.ts";
import type * as UpstreamServing from "./UpstreamServing.ts";

export class UpstreamCall extends Context.Service<
  UpstreamCall,
  {
    /** Runs one upstream call: policy, approval, the call itself, and its audit record. */
    readonly call: (
      principal: HarnessAuth.Principal,
      organizationId: Session.OrganizationId,
      session: UpstreamServing.ContextGrants,
      server: UpstreamServing.ReadyServer,
      tool: string,
      args: McpSchema.ToolArguments,
      call: McpServer.ToolCall,
    ) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError | Approvals.Failure | UpstreamPool.AccessFailure>;
  }
>()("@agx-hub/server/UpstreamCall") {}
