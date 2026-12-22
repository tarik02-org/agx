/**
 * Grants: what the user allows when a session asks, and how it is applied.
 *
 * A resource on request (`Rule.Action` `request`) is turned on for a session that asks with `hub_request_access`:
 * through a form elicitation when the harness answers one inline, else through an access request on the Approvals
 * page. The user denies it, or grants it (`Approval.GrantKind`):
 *
 * - `session`: a grant kept with the session's context (`McpContexts.Grants`); no rule is written;
 * - `hours`: the same grant until it expires, and a rule of the user's turning the resource on in the current place
 *   (`placeOf`) that expires with it;
 * - `always`: the same, for good.
 *
 * Rule grants make it on for the user's future sessions there too; the session grant makes it on now even where a more
 * specific rule keeps it on request. An `ask` tool's approval is once, or for the session (a tool grant): rules only
 * tighten, so allowing a tool for good means changing the server's own policy.
 *
 * Every grant announces the session's context changed, so its harness is told `tools/list_changed`; since not every
 * harness lists again mid-session, a server granted to a session is also reachable through `hub_call_tool`.
 */
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import type * as Approval from "@agx-hub/domain/Approval";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import * as Glob from "effect/Glob";
import type * as Approvals from "./Approvals.ts";
import type * as Configuration from "./Configuration.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as McpContexts from "./McpContexts.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import type * as Database from "./Database.ts";
import type * as MemberAccess from "./MemberAccess.ts";

/** The hub's own failures; deciding opens the approval's sealed arguments too (`Approvals.Failure`). */
type Failure = Database.DatabaseError | Schema.SchemaError | Approvals.Failure;

/**
 * The current place of a context, where `hours` and `always` grants turn something on: the same place My setup's
 * switches use by default, its most specific: the project (path or Git remote), else the client.
 */
export const placeOf = (context: Selection.Context, clientSlug: string): Rule.Conditions =>
  Selection.Context.match(context, {
    // Conditions hold globs; the place is this path or remote alone, whatever `[` or `*` it has.
    Path: ({ path }) => Rule.conditionsOf({ path: [Glob.escape(path)] }),
    GitRemote: ({ gitRemote }) =>
      Rule.conditionsOf({ gitRemote: [Glob.escape(SelectionEngine.normalizeGitRemote(gitRemote))] }),
    None: () => {
      return Rule.conditionsOf({ signals: [ContextSignal.client(clientSlug)] });
    },
  });

/** A resource granted to one session. */
export interface Grant {
  readonly member: MemberAccess.Member;
  /** The session's context key. */
  readonly key: McpContexts.Key;
  readonly resourceId: Resource.ResourceId;
  readonly connection: Resource.ConnectionName;
  readonly kind: "session" | "hours" | "always";
  /** For `hours`. */
  readonly hours: number | null;
  readonly place: Rule.Conditions;
  readonly reason?: string | undefined;
}

export class AccessGrants extends Context.Service<
  AccessGrants,
  {
    /** Turns a resource on for a session, and for `hours` and `always` writes the user's rule. */
    readonly grant: (grant: Grant) => Effect.Effect<void, Configuration.RuleError | Failure>;
    /** Lets an `ask` tool of a server run without asking for the rest of the session. */
    readonly allowTool: (
      key: McpContexts.Key,
      resourceId: Resource.ResourceId,
      tool: string,
    ) => Effect.Effect<void, Failure>;
    /** Records the user's decision on an approval from the web app, and applies what it grants. */
    readonly decide: (
      member: MemberAccess.Member,
      approvalId: Approval.ApprovalId,
      decision: Approval.Decision,
    ) => Effect.Effect<
      Approval.Approval,
      Approval.ApprovalNotFound | Session.InvalidRequest | Configuration.RuleError | Failure
    >;
    /** The `hub_request_access` tool for a session whose selection has resources on request. */
    readonly requestTool: (session: RequestSession) => McpServer.Tool<never>;
  }
>()("@agx-hub/server/AccessGrants") {}

/** What `hub_request_access` acts for. */
export interface RequestSession {
  readonly principal: HarnessAuth.Principal;
  readonly member: MemberAccess.Member;
  readonly key: McpContexts.Key;
  readonly selection: Selection.Selection;
  /** When true, detaches to `pending_approval` immediately without waiting inline or eliciting. */
  readonly background?: boolean | undefined;
}

/** Every resource on request in a selection, with the connections it is on request with. */
export const requestableOf = (
  selection: Selection.Selection,
): ReadonlyArray<{ readonly entry: Selection.Entry; readonly connections: ReadonlyArray<Resource.ConnectionName> }> =>
  [...selection.selected, ...selection.requestable].flatMap((entry) =>
    entry.requestable.length === 0 || !SelectionEngine.offerable(entry.resource.spec)
      ? []
      : [{ entry, connections: entry.requestable }],
  );

/** The server instructions part that tells the harness what it may ask for; `undefined` when nothing is on request. */
export const instructionsOf = (selection: Selection.Selection): string | undefined => {
  const lines = requestableOf(selection).map(({ entry, connections }) => {
    const { resource } = entry;
    const named = connections.filter((connection) => connection !== Resource.defaultConnection);
    const via = named.length === 0 ? "" : ` (connection ${named.join(", ")})`;
    const description = resource.description.trim() === "" ? "" : `: ${resource.description.trim()}`;
    return `- ${resource.id}${via}, ${kindLabel(Resource.kindOf(resource.spec))} "${resource.name}"${description}`;
  });
  return lines.length === 0
    ? undefined
    : [
        "These are available on request: none of their tools or content is served until the user allows it. " +
          "To use one, call hub_request_access with its ID and why you need it; once allowed, an MCP server's tools " +
          "are listed (and callable through hub_call_tool even before your tool list refreshes).",
        ...lines,
      ].join("\n");
};

export const kindLabel = (kind: Resource.ResourceKind): string =>
  ({
    mcp_server: "MCP server",
    skill: "skill",
    instructions: "instructions",
    prompt: "prompt",
    system_prompt: "system prompt edit",
  })[kind];
