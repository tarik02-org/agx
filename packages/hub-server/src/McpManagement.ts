/**
 * agx hub's management tools: a second interface, beside the web app, over the same services. A harness whose
 * credential may manage agx hub (`HarnessAuth.Principal.manage`) gets them on `/mcp` and changes configuration as its
 * user, through the same permission checks as the HTTP API: members change their own resources, rules and skill
 * sources; owners and admins also the organization's, its bundles and skill sources.
 *
 * The list stays short: `hub_list`, `hub_get` and `hub_explain` read; `hub_apply` makes a batch of
 * changes in one transaction, against the configuration revision the caller read; `hub_add_mcp_server`,
 * `hub_connect`, `hub_import_skills` and `hub_edit_skill` run the flows that need more than one change.
 *
 * Secrets never pass through the model: no tool takes a token, header value or client secret. Connecting answers a
 * sign-in link or a one-time link to paste a token (`SecretRequests`), offered as a URL-mode elicitation when the
 * harness takes one. Destructive changes (deleting a resource, bundle or skill, dropping a connection) ask the user
 * first, as `ask` tools of upstream servers do (`Approvals.ask`). Every change announces itself on the `EventBus`, so
 * connected harnesses hear `list_changed` and list again.
 */
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Audit from "@agx-hub/domain/Audit";
import type * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as McpContexts from "./McpContexts.ts";
import type * as MemberAccess from "./MemberAccess.ts";

/** What the server instructions say about the management tools, when they are listed. */
export const instructions =
  "This connection may manage agx hub. Use hub_list and hub_get to look around, hub_apply to change " +
  "configuration (pass the revision hub_list answered as expected_revision), hub_add_mcp_server to add an MCP " +
  "server, hub_connect to sign in to one, hub_import_skills and hub_edit_skill for skills, and " +
  "hub_explain to see why something is on or off. Never ask the user for a token or password: hub_connect " +
  "gives them a link to enter it in agx hub. Changes show up in this session at once.";

/** Who calls, from where: the connection the tools serve. */
export interface Caller {
  readonly principal: HarnessAuth.Principal;
  readonly member: MemberAccess.Member;
  readonly key: McpContexts.Key;
  /** The agent the connection said it is, which management calls are recorded with. */
  readonly agent: Audit.Agent;
  /** The selection the connection was served with this request. */
  readonly selection: Selection.Selection;
  /** Context headers from the request, preserved if a destructive call detaches for approval. */
  readonly headers: McpContexts.FromHeaders;
}

export interface ToolsOptions {
  /** When true, destructive calls detach to `pending_approval` immediately without waiting inline. */
  readonly background?: boolean | undefined;
}

export class McpManagement extends Context.Service<
  McpManagement,
  {
    /** The management tools for a connection whose credential may manage agx hub, in an organization. */
    readonly toolsFor: (caller: Caller, options?: ToolsOptions) => ReadonlyArray<McpServer.Tool<never>>;
    /** The memory tools (`MemoryTools`) for a connection where memory is on, whether or not it may manage agx hub. */
    readonly memoryToolsFor: (caller: Caller, options?: ToolsOptions) => ReadonlyArray<McpServer.Tool<never>>;
    /** Executes a previously approved call of a management or memory tool without prompting again. */
    readonly executeApproved: (
      caller: Caller,
      tool: string,
      args: McpSchema.ToolArguments,
    ) => Effect.Effect<McpSchema.CallToolResult, McpError.McpToolError>;
  }
>()("@agx-hub/server/McpManagement") {}
