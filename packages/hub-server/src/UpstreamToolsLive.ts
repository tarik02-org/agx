import * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Team from "@agx-hub/domain/Team";
import * as McpError from "@agx-hub/mcp/McpError";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Types from "effect/Types";
import type { McpHttp } from "@agx-hub/mcp/McpHttp";
import type * as AccessGrants from "./AccessGrants.ts";
import type * as AuthConfig from "./AuthConfig.ts";
import type * as BackgroundCalls from "./BackgroundCalls.ts";
import * as Configuration from "./Configuration.ts";
import type * as EventBus from "./EventBus.ts";
import type * as McpContexts from "./McpContexts.ts";
import * as Organizations from "./Organizations.ts";
import type * as ServerConfig from "./ServerConfig.ts";
import type * as Approvals from "./Approvals.ts";
import * as AuditLog from "./AuditLog.ts";
import * as UpstreamCall from "./UpstreamCall.ts";
import { UpstreamCallLive } from "./UpstreamCallLive.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamPool from "./UpstreamPool.ts";
import { UpstreamPoolLive } from "./UpstreamPoolLive.ts";
import * as UpstreamServing from "./UpstreamServing.ts";
import { UpstreamServingLive } from "./UpstreamServingLive.ts";
import * as UpstreamAccess from "./UpstreamAccess.ts";
import * as MemberAccess from "./MemberAccess.ts";
import { UpstreamTools } from "./UpstreamTools.ts";
import type { ApprovedCall } from "./UpstreamTools.ts";

export const makeUpstreamTools = Effect.fn("makeUpstreamTools")(function* () {
  const credentials = yield* UpstreamCredentials.UpstreamCredentials;
  const configuration = yield* Configuration.Configuration;
  const organizations = yield* Organizations.Organizations;
  const pool = yield* UpstreamPool.UpstreamPool;
  const serving = yield* UpstreamServing.UpstreamServing;
  const callUpstream = yield* UpstreamCall.UpstreamCall;
  const auditLog = yield* AuditLog.AuditLog;

  const preview = Effect.fn("UpstreamTools.preview")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName,
  ) {
    const resources = yield* configuration.listResources(member.membership.id);
    const resource = resources.find((candidate) => candidate.id === resourceId);
    if (
      resource === undefined ||
      !Resource.ResourceSpec.guards.McpServer(resource.spec) ||
      !MemberAccess.visibleTo(resource, member.userId, MemberAccess.isManager(member.membership))
    ) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    const spec = resource.spec;
    const teams: ReadonlyArray<{ readonly id: Team.TeamId }> = yield* organizations.teamsOf(
      member.membership.id,
      member.userId,
    );
    const access = yield* credentials.access(
      { organizationId: member.membership.id, userId: member.userId, teamIds: teams.map((team) => team.id) },
      spec,
      resource,
      connection,
    );
    const failed = (error: string): Credential.ServerTools => ({
      resourceId,
      connection,
      via: null,
      credentialName: null,
      tools: [],
      error,
    });
    return yield* UpstreamAccess.Access.match(access, {
      NeedsConnection: () => Effect.succeed(failed("Connect to this server first: sign in or enter your token")),
      Unavailable: ({ reason }) => Effect.succeed(failed(reason)),
      Ready: ({ credentialId, key, via, credentialName }) => {
        const poolKey = new UpstreamPool.PoolKey({
          url: spec.url,
          credentialId,
          accessKey: key,
          personal: via === "personal",
        });
        return pool.forget(poolKey).pipe(
          Effect.andThen(pool.tools.fetch(poolKey)),
          Effect.map((tools): Credential.ServerTools => ({
            resourceId,
            connection,
            via,
            credentialName,
            tools: tools.map((tool) => {
              let annotations: Types.Mutable<Resource.ToolAnnotations> | undefined;
              if (tool.annotations !== undefined) {
                annotations = {};
                if (tool.annotations.readOnlyHint !== undefined) {
                  annotations.readOnlyHint = tool.annotations.readOnlyHint;
                }
                if (tool.annotations.destructiveHint !== undefined) {
                  annotations.destructiveHint = tool.annotations.destructiveHint;
                }
                if (tool.annotations.idempotentHint !== undefined) {
                  annotations.idempotentHint = tool.annotations.idempotentHint;
                }
                if (tool.annotations.openWorldHint !== undefined) {
                  annotations.openWorldHint = tool.annotations.openWorldHint;
                }
              }
              const preview: Types.Mutable<Credential.ToolPreview> = {
                name: tool.name,
                namespacedName: UpstreamServing.namespacedName(resourceId, tool.name),
                title: tool.title ?? null,
                description: tool.description ?? "",
                policy: Resource.policyOf(spec.policy, tool.name, annotations),
                inputSchema: tool.inputSchema,
              };
              if (annotations !== undefined) {
                preview.annotations = annotations;
              }
              return preview;
            }),
            error: null,
          })),
          Effect.catchTag("UpstreamFailed", (error) => Effect.succeed(failed(error.description))),
        );
      },
    });
  });

  const executeApproved = Effect.fn("UpstreamTools.executeApproved")(function* (approved: ApprovedCall) {
    const audit: AuditLog.Call = {
      organizationId: approved.organizationId,
      userId: approved.userId,
      client: approved.client,
      resourceId: approved.resourceId,
      tool: approved.tool,
      agent: approved.agent,
    };
    const failWith = (outcome: "blocked" | "failed", message: string) =>
      auditLog.record(audit, outcome, 0).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not record a tool call", cause)),
        Effect.andThen(Effect.fail(McpError.toolError(approved.tool, message))),
      );
    const membership = yield* organizations.membership(approved.userId);
    if (Option.isNone(membership) || membership.value.id !== approved.organizationId) {
      return yield* failWith("failed", "The caller is no longer a member of the organization");
    }
    const resources = yield* configuration.listResources(approved.organizationId);
    const resource = resources.find((candidate) => candidate.id === approved.resourceId);
    if (
      resource === undefined ||
      !Resource.ResourceSpec.guards.McpServer(resource.spec) ||
      !MemberAccess.visibleTo(resource, approved.userId, MemberAccess.isManager(membership.value))
    ) {
      return yield* failWith("failed", `The server ${approved.label} is no longer available`);
    }
    const spec = resource.spec;
    const allPolicies = [spec.policy, ...approved.policies];
    const teams: ReadonlyArray<{ readonly id: Team.TeamId }> = yield* organizations.teamsOf(
      approved.organizationId,
      approved.userId,
    );
    const access = yield* credentials.access(
      { organizationId: approved.organizationId, userId: approved.userId, teamIds: teams.map((team) => team.id) },
      spec,
      resource,
      approved.connection,
    );
    return yield* UpstreamAccess.Access.match(access, {
      NeedsConnection: ({ kinds }) =>
        failWith(
          "failed",
          kinds.includes("oauth")
            ? `Sign in to ${approved.label} in agx hub to use it`
            : `Enter your ${kinds.includes("bearer") ? "token" : "headers"} for ${approved.label} in agx hub to use it`,
        ),
      Unavailable: ({ reason }) => failWith("failed", reason),
      Ready: ({ credentialId, key, via }) =>
        Effect.gen(function* () {
          const poolKey = new UpstreamPool.PoolKey({
            url: spec.url,
            credentialId,
            accessKey: key,
            personal: via === "personal",
          });
          const needsAnnotations = allPolicies.some((policy) => policy.annotations !== undefined);
          const toolAnnotations = needsAnnotations
            ? yield* pool.tools.get(poolKey).pipe(
                Effect.map((list) => list.find((candidate) => candidate.name === approved.tool)?.annotations),
                Effect.catchTag("UpstreamFailed", () => Effect.undefined),
              )
            : undefined;
          if (Resource.toolPolicy(allPolicies, approved.tool, toolAnnotations) === "block") {
            return yield* failWith(
              "blocked",
              `The tool ${approved.tool} of ${approved.label} is blocked by agx hub's policy`,
            );
          }
          return yield* callUpstream.executeDirect({
            audit,
            poolKey,
            spec,
            label: approved.label,
            tool: approved.tool,
            args: approved.args,
            logOwner: via === "personal" ? approved.userId : undefined,
          });
        }),
    });
  });

  return UpstreamTools.of({
    forConnection: serving.forConnection,
    invalidate: pool.invalidate,
    invalidateAll: pool.invalidateAll,
    preview,
    executeApproved,
  });
});

export const UpstreamToolsLive: Layer.Layer<
  UpstreamTools,
  never,
  | UpstreamCredentials.UpstreamCredentials
  | McpContexts.McpContexts
  | Configuration.Configuration
  | Organizations.Organizations
  | Approvals.Approvals
  | AuditLog.AuditLog
  | McpHttp
  | AuthConfig.AuthConfig
  | ServerConfig.ServerConfig
  | EventBus.EventBus
  | AccessGrants.AccessGrants
  | BackgroundCalls.BackgroundCalls
> = Layer.effect(UpstreamTools, makeUpstreamTools()).pipe(
  Layer.provide(UpstreamServingLive.pipe(Layer.provideMerge(UpstreamCallLive), Layer.provideMerge(UpstreamPoolLive))),
);
