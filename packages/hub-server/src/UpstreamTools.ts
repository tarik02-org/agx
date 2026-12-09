/**
 * The upstream MCP servers of a connection's selection, as tools, prompts and resources of agx hub's `/mcp` endpoint
 * (`UpstreamServing`), reached over pooled connections (`UpstreamPool`) and called through `UpstreamCall`.
 */
import * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Team from "@agx-hub/domain/Team";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpClient from "effect/http/HttpClient";
import type * as AccessGrants from "./AccessGrants.ts";
import type * as AuthConfig from "./AuthConfig.ts";
import * as Configuration from "./Configuration.ts";
import type * as Database from "./Database.ts";
import type * as EventBus from "./EventBus.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as McpContexts from "./McpContexts.ts";
import * as Organizations from "./Organizations.ts";
import type * as ServerConfig from "./ServerConfig.ts";
import type * as Approvals from "./Approvals.ts";
import type * as AuditLog from "./AuditLog.ts";
import * as UpstreamCall from "./UpstreamCall.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamPool from "./UpstreamPool.ts";
import * as UpstreamServing from "./UpstreamServing.ts";
import * as UpstreamAccess from "./UpstreamAccess.ts";
import * as MemberAccess from "./MemberAccess.ts";

type Failure = Database.Failure;

export class UpstreamTools extends Context.Service<
  UpstreamTools,
  {
    /** The tools and reports of the selection's MCP servers for a connection. */
    readonly forConnection: (
      principal: HarnessAuth.Principal,
      selection: Selection.Selection,
      session: UpstreamServing.ContextGrants,
    ) => Effect.Effect<UpstreamServing.Upstream, Failure>;
    /** Forgets the cached `list` of every connection to `url`, after its server announced a change. */
    readonly invalidate: (url: string, list: EventBus.UpstreamList) => Effect.Effect<void>;
    /** Forgets every cached list, when this replica may have missed announcements. */
    readonly invalidateAll: Effect.Effect<void>;
    /** A server's tools fetched now with the member's own access to it, for the web app. */
    readonly preview: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
    ) => Effect.Effect<Credential.ServerTools, Resource.ResourceNotFound | Failure>;
  }
>()("@agx-hub/server/UpstreamTools") {}

export const make = Effect.fn("UpstreamTools.make")(function* () {
  const credentials = yield* UpstreamCredentials.UpstreamCredentials;
  const configuration = yield* Configuration.Configuration;
  const organizations = yield* Organizations.Organizations;
  const pool = yield* UpstreamPool.make();
  const callUpstream = yield* UpstreamCall.make(pool);
  const serving = yield* UpstreamServing.make(pool, callUpstream);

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
          Effect.catchTag("UpstreamFailed", (error) => Effect.succeed(failed(error.message))),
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

export const layer: Layer.Layer<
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
> = Layer.effect(UpstreamTools, make());
