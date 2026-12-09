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
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import type * as Audit from "@agx-hub/domain/Audit";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as AuthConfig from "./AuthConfig.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as Clients from "./Clients.ts";
import * as ManagementApply from "./ManagementApply.ts";
import * as ManagementConnect from "./ManagementConnect.ts";
import * as ManagementExplain from "./ManagementExplain.ts";
import * as ManagementList from "./ManagementList.ts";
import * as ManagementServers from "./ManagementServers.ts";
import * as ManagementSkills from "./ManagementSkills.ts";
import type * as ManagementTool from "./ManagementTool.ts";
import type * as McpContexts from "./McpContexts.ts";
import * as Organizations from "./Organizations.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as SkillSources from "./SkillSources.ts";
import * as Approvals from "./Approvals.ts";
import * as AuditLog from "./AuditLog.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamProbe from "./UpstreamProbe.ts";
import * as MemberAccess from "./MemberAccess.ts";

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
}

export class McpManagement extends Context.Service<
  McpManagement,
  {
    /** The management tools for a connection whose credential may manage agx hub, in an organization. */
    readonly toolsFor: (caller: Caller) => ReadonlyArray<McpServer.Tool<never>>;
  }
>()("@agx-hub/server/McpManagement") {}

export const make = Effect.fn("McpManagement.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const configuration = yield* Configuration.Configuration;
  const credentials = yield* UpstreamCredentials.UpstreamCredentials;
  const probe = yield* UpstreamProbe.UpstreamProbe;
  const sources = yield* SkillSources.SkillSources;
  const local = yield* LocalSkills.LocalSkills;
  const clients = yield* Clients.Clients;
  const secretRequests = yield* SecretRequests.SecretRequests;
  const approvals = yield* Approvals.Approvals;
  const auditLog = yield* AuditLog.AuditLog;
  const organizations = yield* Organizations.Organizations;
  const events = yield* EventBus.EventBus;
  const authConfig = yield* AuthConfig.AuthConfig;
  const origin = authConfig.publicUrl.origin;

  const revisionOf = Effect.fn("McpManagement.revisionOf")(function* (organizationId: Session.OrganizationId) {
    const rows = yield* sql<{ revision: string }>`
      SELECT revision::text AS revision FROM config_revisions WHERE organization_id = ${organizationId}
    `;
    return Number(rows[0]?.revision ?? "0");
  });

  const announce = (organizationId: Session.OrganizationId) =>
    Effect.andThen(
      events.publish(EventBus.Event.cases.ConfigChanged.make({ organizationId })),
      events.publish(EventBus.Event.cases.SelectionChanged.make({ organizationId, userId: null })),
    );

  /** Appends a management call to the audit log, as an upstream call is; a failure to record is only logged. */
  const record = (caller: Caller, tool: string, outcome: Audit.Outcome, started: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (ended) =>
      auditLog
        .record(
          {
            organizationId: caller.member.membership.id,
            userId: caller.member.userId,
            client: { id: caller.principal.client.id, name: caller.principal.client.name },
            resourceId: null,
            tool,
            agent: caller.agent,
          },
          outcome,
          ended - started,
        )
        .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not record a management call", cause))),
    );

  const toolsFor = (caller: Caller): ReadonlyArray<McpServer.Tool<never>> => {
    const { member, principal } = caller;
    const organizationId = member.membership.id;
    const author: Skill.VersionAuthor = { id: member.userId, name: principal.user.name };
    const viewer: SkillSources.Viewer = { userId: member.userId, manager: MemberAccess.isManager(member.membership) };

    const context: ManagementTool.Context = {
      sql,
      configuration,
      credentials,
      probe,
      sources,
      local,
      clients,
      secretRequests,
      organizations,
      principal,
      member,
      organizationId,
      author,
      viewer,
      selection: caller.selection,
      onHere: (resourceId) => caller.selection.selected.some((entry) => entry.resource.id === resourceId),
      revision: revisionOf(organizationId),
      announce: announce(organizationId),
      audited: (tool, run) =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis;
          const recorded = yield* Ref.make(false);
          const finish = (outcome: Audit.Outcome) =>
            Effect.andThen(Ref.set(recorded, true), record(caller, tool, outcome, started));
          const once = (outcome: Audit.Outcome) =>
            Effect.flatMap(Ref.get(recorded), (done) => (done ? Effect.void : finish(outcome)));
          return yield* run(finish).pipe(
            Effect.tap((result) => (Predicate.isTagged(result, "InputRequired") ? Effect.void : once("ok"))),
            Effect.tapError(() => once("error")),
          );
        }),
      approve: (tool, args, call, what, finish) =>
        Approvals.ask(approvals, {
          call: {
            organizationId,
            userId: member.userId,
            client: { id: principal.client.id, name: principal.client.name },
            resourceId: null,
            tool,
          },
          args,
          toolCall: call,
          question: () =>
            `Allow your agent on ${principal.client.name} to make these changes in agx hub?\n\n` +
            what.map((line) => `- ${line}`).join("\n"),
          subject: `This change (${what.join("; ")})`,
          approvalUrl: (approvalId) => `${origin}/approvals?id=${approvalId}`,
          finish,
        }),
    };

    return [
      ManagementList.list(context),
      ManagementList.get(context),
      ManagementApply.apply(context),
      ManagementServers.addServer(context),
      ManagementConnect.connect(context),
      ManagementSkills.importSkills(context),
      ManagementSkills.editSkill(context),
      ManagementExplain.explain(context),
    ];
  };

  return McpManagement.of({ toolsFor });
});

export const layer: Layer.Layer<
  McpManagement,
  never,
  | SqlClient.SqlClient
  | Configuration.Configuration
  | UpstreamCredentials.UpstreamCredentials
  | UpstreamProbe.UpstreamProbe
  | SkillSources.SkillSources
  | LocalSkills.LocalSkills
  | Clients.Clients
  | SecretRequests.SecretRequests
  | Approvals.Approvals
  | AuditLog.AuditLog
  | Organizations.Organizations
  | EventBus.EventBus
  | AuthConfig.AuthConfig
> = Layer.effect(McpManagement, make());
