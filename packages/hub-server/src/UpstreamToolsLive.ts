import * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Team from "@agx-hub/domain/Team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpClient from "effect/http/HttpClient";
import type * as AccessGrants from "./AccessGrants.ts";
import type * as AuthConfig from "./AuthConfig.ts";
import * as Configuration from "./Configuration.ts";
import type * as EventBus from "./EventBus.ts";
import type * as McpContexts from "./McpContexts.ts";
import * as Organizations from "./Organizations.ts";
import type * as ServerConfig from "./ServerConfig.ts";
import type * as Approvals from "./Approvals.ts";
import type * as AuditLog from "./AuditLog.ts";
import { UpstreamCallLive } from "./UpstreamCallLive.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamPool from "./UpstreamPool.ts";
import { UpstreamPoolLive } from "./UpstreamPoolLive.ts";
import * as UpstreamServing from "./UpstreamServing.ts";
import { UpstreamServingLive } from "./UpstreamServingLive.ts";
import * as UpstreamAccess from "./UpstreamAccess.ts";
import * as MemberAccess from "./MemberAccess.ts";
import { UpstreamTools } from "./UpstreamTools.ts";

export const makeUpstreamTools = Effect.fn("makeUpstreamTools")(function* () {
  const credentials = yield* UpstreamCredentials.UpstreamCredentials;
  const configuration = yield* Configuration.Configuration;
  const organizations = yield* Organizations.Organizations;
  const pool = yield* UpstreamPool.UpstreamPool;
  const serving = yield* UpstreamServing.UpstreamServing;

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
            tools: tools.map((tool) => ({
              name: tool.name,
              namespacedName: UpstreamServing.namespacedName(resourceId, tool.name),
              title: tool.title ?? null,
              description: tool.description ?? "",
              policy: Resource.policyOf(spec.policy, tool.name),
              inputSchema: tool.inputSchema,
            })),
            error: null,
          })),
          Effect.catchTag("UpstreamFailed", (error) => Effect.succeed(failed(error.description))),
        );
      },
    });
  });

  return UpstreamTools.of({
    forConnection: serving.forConnection,
    invalidate: pool.invalidate,
    invalidateAll: pool.invalidateAll,
    preview,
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
  | HttpClient.HttpClient
  | AuthConfig.AuthConfig
  | ServerConfig.ServerConfig
  | EventBus.EventBus
  | AccessGrants.AccessGrants
> = Layer.effect(UpstreamTools, makeUpstreamTools()).pipe(
  Layer.provide(UpstreamServingLive.pipe(Layer.provide(UpstreamCallLive), Layer.provideMerge(UpstreamPoolLive))),
);
