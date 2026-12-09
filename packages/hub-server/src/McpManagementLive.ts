import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import type * as Audit from "@agx-hub/domain/Audit";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as AuthConfig from "./AuthConfig.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as Clients from "./Clients.ts";
import * as ManagementApply from "./ManagementApply.ts";
import * as ManagementConnect from "./ManagementConnect.ts";
import * as ManagementExplain from "./ManagementExplain.ts";
import * as ManagementList from "./ManagementList.ts";
import * as ManagementServers from "./ManagementServers.ts";
import * as ManagementSkills from "./ManagementSkills.ts";
import type * as ManagementTool from "./ManagementTool.ts";
import * as Organizations from "./Organizations.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as SkillSources from "./SkillSources.ts";
import * as Approvals from "./Approvals.ts";
import * as AuditLog from "./AuditLog.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamProbe from "./UpstreamProbe.ts";
import * as MemberAccess from "./MemberAccess.ts";
import { McpManagement } from "./McpManagement.ts";
import type { Caller } from "./McpManagement.ts";

export const makeMcpManagement = Effect.fn("makeMcpManagement")(function* () {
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

export const McpManagementLive: Layer.Layer<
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
> = Layer.effect(McpManagement, makeMcpManagement());
