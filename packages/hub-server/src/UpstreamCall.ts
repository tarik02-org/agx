/**
 * Calling an upstream tool for a connection.
 *
 * Calls forward the client's progress requests and log messages (see `McpLogs` for which call a log message reaches),
 * are cancelled upstream when the client cancels them, and time out after the server's `callTimeoutSeconds`.
 *
 * Every call goes through the server's effective policy (`allow`, `ask`, `block`: the strictest of its own and the
 * applying rules' tightenings, `Selection.policiesOf`) and into the audit log. `ask` asks the user through an
 * elicitation when the harness can answer one; otherwise the call waits for the user to decide in the web app, and
 * fails with the link only when no decision comes in time, the approval then letting the next identical call through
 * (`Approvals.ask`). Either way the user may allow the tool for the session instead.
 */
import type * as Audit from "@agx-hub/domain/Audit";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Approvals from "./Approvals.ts";
import type * as AuditLog from "./AuditLog.ts";
import type * as BackgroundCalls from "./BackgroundCalls.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as UpstreamPool from "./UpstreamPool.ts";
import type * as UpstreamServing from "./UpstreamServing.ts";

export interface DirectCall {
  readonly audit: AuditLog.Call;
  readonly poolKey: UpstreamPool.PoolKey;
  readonly spec: typeof Resource.ResourceSpec.cases.McpServer.Type;
  readonly label: string;
  readonly tool: string;
  readonly args: McpSchema.ToolArguments;
  readonly logOwner?: string | undefined;
  readonly toolCall?: McpServer.ToolCall | undefined;
}

export class UpstreamCall extends Context.Service<
  UpstreamCall,
  {
    /** Runs one upstream call: policy, approval, auto-backgrounding, the call itself, and its audit record. */
    readonly call: (
      principal: HarnessAuth.Principal,
      organizationId: Session.OrganizationId,
      session: UpstreamServing.ContextGrants,
      server: UpstreamServing.ReadyServer,
      tool: string,
      args: McpSchema.ToolArguments,
      call: McpServer.ToolCall,
    ) => Effect.Effect<
      McpServer.ToolAnswer,
      McpError.McpToolError | Approvals.Failure | BackgroundCalls.Failure | UpstreamPool.AccessFailure
    >;
    /** Starts an upstream call explicitly in the background (or `pending_approval` if gated by `ask`). */
    readonly startBackground: (
      principal: HarnessAuth.Principal,
      organizationId: Session.OrganizationId,
      session: UpstreamServing.ContextGrants,
      server: UpstreamServing.ReadyServer,
      tool: string,
      args: McpSchema.ToolArguments,
    ) => Effect.Effect<
      McpSchema.CallToolResult,
      McpError.McpToolError | Approvals.Failure | BackgroundCalls.Failure | UpstreamPool.AccessFailure
    >;
    /** Executes an already-authorized upstream call directly (used after deferred approval). */
    readonly executeDirect: (
      direct: DirectCall,
    ) => Effect.Effect<McpSchema.CallToolResult, McpError.McpToolError | UpstreamPool.AccessFailure>;
  }
>()("@agx-hub/server/UpstreamCall") {}

export type { Audit };
