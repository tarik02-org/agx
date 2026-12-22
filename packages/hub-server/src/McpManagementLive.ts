import * as Audit from "@agx-hub/domain/Audit";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as AuthConfig from "./AuthConfig.ts";
import * as BackgroundCalls from "./BackgroundCalls.ts";
import { ConfigRevisionStore } from "./ConfigRevisionStore.ts";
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
import * as Memories from "./memory/Memories.ts";
import * as MemoryTools from "./memory/MemoryTools.ts";
import * as Organizations from "./Organizations.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as SkillSources from "./SkillSources.ts";
import * as Approvals from "./Approvals.ts";
import * as AuditLog from "./AuditLog.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamProbe from "./UpstreamProbe.ts";
import * as MemberAccess from "./MemberAccess.ts";
import * as Transactions from "./Transactions.ts";
import { McpManagement } from "./McpManagement.ts";
import type { Caller, ToolsOptions } from "./McpManagement.ts";

const backgroundToolCall: McpServer.ToolCall = {
  canElicit: false,
  canElicitUrl: false,
  elicited: () => Option.none(),
  wantsProgress: false,
  progress: () => Effect.void,
  log: () => Effect.void,
};

const managementTools = (context: ManagementTool.Context): ReadonlyArray<McpServer.Tool<never>> => [
  ManagementList.list(context),
  ManagementList.get(context),
  ManagementApply.apply(context),
  ManagementServers.addServer(context),
  ManagementConnect.connect(context),
  ManagementSkills.importSkills(context),
  ManagementSkills.editSkill(context),
  ManagementExplain.explain(context),
];

export const makeMcpManagement = Effect.fn("makeMcpManagement")(function* () {
  const transactions = yield* Transactions.Transactions;
  const revisions = yield* ConfigRevisionStore;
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
  const memories = yield* Memories.Memories;
  const events = yield* EventBus.EventBus;
  const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
  const authConfig = yield* AuthConfig.AuthConfig;
  const origin = authConfig.publicUrl.origin;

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

  const contextOf = (
    caller: Caller,
    options: { readonly background: boolean; readonly skipApproval: boolean },
  ): ManagementTool.Context => {
    const { member, principal } = caller;
    const organizationId = member.membership.id;
    const author: Skill.VersionAuthor = { id: member.userId, name: principal.user.name };
    const viewer: SkillSources.Viewer = { userId: member.userId, manager: MemberAccess.isManager(member.membership) };

    const runAudited = <R>(
      tool: string,
      run: (
        finish: (outcome: Audit.Outcome) => Effect.Effect<void>,
      ) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError, R>,
    ): Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError, R> =>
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
      });

    const metaFor = (tool: string): BackgroundCalls.CallMeta => ({
      organizationId,
      userId: member.userId,
      clientId: principal.client.id,
      contextKey: caller.key,
      kind: "management",
      server: Audit.hubServer,
      resourceId: null,
      connectionName: null,
      tool,
    });

    return {
      transactions,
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
      revision: revisions.current(organizationId),
      lockRevision: revisions.lock(organizationId),
      announce: announce(organizationId),
      audited: (tool, run) =>
        options.background && !options.skipApproval
          ? Effect.flatMap(Clock.currentTimeMillis, (started) =>
              run((outcome) => record(caller, tool, outcome, started)),
            )
          : runAudited(tool, run),
      approve: (tool, args, call, what, finish) =>
        options.skipApproval
          ? Effect.succeedNone
          : backgroundCalls.withApprovalWait((remaining) =>
              Effect.gen(function* () {
                const asked = yield* Approvals.ask(approvals, {
                  call: {
                    organizationId,
                    userId: member.userId,
                    client: { id: principal.client.id, name: principal.client.name },
                    resourceId: null,
                    tool,
                  },
                  args,
                  toolCall: options.background ? backgroundToolCall : call,
                  question: () =>
                    `Allow your agent on ${principal.client.name} to make these changes in agx hub?\n\n` +
                    what.map((line) => `- ${line}`).join("\n"),
                  subject: `This change (${what.join("; ")})`,
                  approvalUrl: (approvalId) => `${origin}/approvals?id=${approvalId}`,
                  finish,
                  maxWait: options.background ? Duration.zero : remaining,
                });
                return yield* Approvals.AskOutcome.$match(asked, {
                  Proceed: () => Effect.succeed([false, Option.none<McpServer.ToolAnswer>()] as const),
                  InputRequired: ({ input }) =>
                    Effect.succeed([true, Option.some<McpServer.ToolAnswer>(input)] as const),
                  PendingApproval: ({ approvalId, expiresAt }) =>
                    backgroundCalls
                      .registerPendingApproval({
                        ...metaFor(tool),
                        approvalId,
                        expiresAt,
                        payload: BackgroundCalls.DeferredPayload.cases.Management.make({
                          args,
                          agent: caller.agent,
                          headersContext: caller.headers.context,
                          headersSignals: [...caller.headers.signals],
                          headersHarness: caller.headers.harness,
                          headersHarnessDefinition: caller.headers.harnessDefinition,
                        }),
                      })
                      .pipe(
                        Effect.map((detached) => [true, Option.some<McpServer.ToolAnswer>(detached)] as const),
                        Effect.catchTags({
                          CallLimitExceeded: (error) => Effect.fail(McpError.toolError(tool, error.message)),
                          CallAlreadySettled: (error) => Effect.fail(McpError.toolError(tool, error.message)),
                        }),
                      ),
                });
              }),
            ),
      execute: (tool, run) =>
        options.background && !options.skipApproval
          ? backgroundCalls
              .startRunning(
                metaFor(tool),
                runAudited(tool, () => run),
              )
              .pipe(
                Effect.catchTag("CallLimitExceeded", (error) => Effect.fail(McpError.toolError(tool, error.message))),
              )
          : run,
    };
  };

  const memoryTools = (caller: Caller, context: ManagementTool.Context) =>
    MemoryTools.isOn(caller.selection) ? MemoryTools.tools({ tool: context, memories, agent: caller.agent }) : [];

  const toolsFor = (caller: Caller, options?: ToolsOptions) =>
    managementTools(contextOf(caller, { background: options?.background === true, skipApproval: false }));

  const memoryToolsFor = (caller: Caller, options?: ToolsOptions) =>
    memoryTools(caller, contextOf(caller, { background: options?.background === true, skipApproval: false }));

  const executeApproved = Effect.fn("McpManagement.executeApproved")(function* (
    caller: Caller,
    toolName: string,
    args: McpSchema.ToolArguments,
  ) {
    const context = contextOf(caller, { background: true, skipApproval: true });
    const tools = MemoryTools.isMemoryTool(toolName) ? memoryTools(caller, context) : managementTools(context);
    const tool = tools.find((candidate) => candidate.name === toolName);
    if (tool === undefined) {
      return yield* McpError.toolError(toolName, `Management tool ${toolName} is not available`);
    }
    const answer = yield* tool.handler(args, backgroundToolCall);
    if (Predicate.isTagged(answer, "InputRequired")) {
      return yield* McpError.toolError(toolName, `Management tool ${toolName} requested interactive input`);
    }
    return answer;
  });

  return McpManagement.of({ toolsFor, memoryToolsFor, executeApproved });
});

export const McpManagementLive: Layer.Layer<
  McpManagement,
  never,
  | Transactions.Transactions
  | ConfigRevisionStore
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
  | Memories.Memories
  | EventBus.EventBus
  | BackgroundCalls.BackgroundCalls
  | AuthConfig.AuthConfig
> = Layer.effect(McpManagement, makeMcpManagement());
