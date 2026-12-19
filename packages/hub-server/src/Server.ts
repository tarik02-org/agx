import * as HubApi from "@agx-hub/domain/HubApi";
import { McpHttpLive } from "@agx-hub/mcp/McpHttpLive";
import { McpServerLive } from "@agx-hub/mcp/McpServerLive";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { AccessGrantsLive } from "./AccessGrantsLive.ts";
import * as AccountHandlers from "./AccountHandlers.ts";
import * as Auth from "./Auth.ts";
import { AuthenticationLive } from "./AuthenticationLive.ts";
import { ConfigurationLive } from "./ConfigurationLive.ts";
import { CleanupLive } from "./CleanupLive.ts";
import * as ConfigurationHandlers from "./ConfigurationHandlers.ts";
import { HarnessAuthLive } from "./HarnessAuthLive.ts";
import { LocalSkillsLive } from "./LocalSkillsLive.ts";
import { ClientsLive } from "./ClientsLive.ts";
import { McpChangesLive } from "./McpChangesLive.ts";
import { McpContextsLive } from "./McpContextsLive.ts";
import * as McpEndpoint from "./McpEndpoint.ts";
import * as McpManagementLiveModule from "./McpManagementLive.ts";
import type * as NetworkGuard from "./NetworkGuard.ts";
import { NetworkGuardLive } from "./NetworkGuardLive.ts";
import * as OAuthHandlers from "./OAuthHandlers.ts";
import * as OrganizationHandlers from "./OrganizationHandlers.ts";
import { OrganizationsLive } from "./OrganizationsLive.ts";
import { SecretRequestsLive } from "./SecretRequestsLive.ts";
import * as ServerConfig from "./ServerConfig.ts";
import { GitLive } from "./GitLive.ts";
import { SkillSourcesLive } from "./SkillSourcesLive.ts";
import { SkillStoreLive } from "./SkillStoreLive.ts";
import * as SkillsHandlers from "./SkillsHandlers.ts";
import { SkillsServingLive } from "./SkillsServingLive.ts";
import * as SkillUpdater from "./SkillUpdater.ts";
import * as SystemHandlers from "./SystemHandlers.ts";
import * as SystemPromptHandlers from "./SystemPromptHandlers.ts";
import { SystemPromptsLive } from "./SystemPromptsLive.ts";
import { ApprovalsLive } from "./ApprovalsLive.ts";
import { AuditLogLive } from "./AuditLogLive.ts";
import { BackgroundCallsLive } from "./BackgroundCallsLive.ts";
import { BackgroundCallStoreLive } from "./BackgroundCallStoreLive.ts";
import { BackgroundCallSweeperLive, BackgroundCallWorkerLive } from "./BackgroundCallWorkerLive.ts";
import { UpstreamCredentialsLive } from "./UpstreamCredentialsLive.ts";
import * as UpstreamHandlers from "./UpstreamHandlers.ts";
import { UpstreamProbeLive } from "./UpstreamProbeLive.ts";
import { UpstreamToolsLive } from "./UpstreamToolsLive.ts";
import { TransactionsLive } from "./TransactionsLive.ts";
import { CredentialStoreLive } from "./CredentialStoreLive.ts";
import { SecretRequestStoreLive } from "./SecretRequestStoreLive.ts";
import { ServerSecretStoreLive } from "./ServerSecretStoreLive.ts";
import { SkillSourceStoreLive } from "./SkillSourceStoreLive.ts";
import { SkillVersionStoreLive } from "./SkillVersionStoreLive.ts";
import { UpstreamOAuthStoreLive } from "./UpstreamOAuthStoreLive.ts";
import { ApprovalStoreLive } from "./ApprovalStoreLive.ts";
import { AuditStoreLive } from "./AuditStoreLive.ts";
import { AuthStoreLive } from "./AuthStoreLive.ts";
import { ClientStoreLive } from "./ClientStoreLive.ts";
import { McpContextStoreLive } from "./McpContextStoreLive.ts";
import { ResourceStoreLive } from "./ResourceStoreLive.ts";
import { BundleStoreLive } from "./BundleStoreLive.ts";
import { ContextStoreLive } from "./ContextStoreLive.ts";
import { CapturedPromptStoreLive } from "./CapturedPromptStoreLive.ts";
import { RuleStoreLive } from "./RuleStoreLive.ts";
import { ConfigRevisionStoreLive } from "./ConfigRevisionStoreLive.ts";
import { EventLogStoreLive } from "./EventLogStoreLive.ts";
import * as WebApp from "./WebApp.ts";

/**
 * The services the routes run on, over a migrated database (`SqlClient`), Better Auth (`Auth`), the master key
 * (`Encryption`), the `HttpClient` upstream servers are reached with, the blob store and platform (`git`, files)
 * skill imports use, and the `EventBus` replicas share changes on.
 */
export const layerServicesWith = <E, R>(networkGuard: Layer.Layer<NetworkGuard.NetworkGuard, E, R>) =>
  BackgroundCallWorkerLive.pipe(
    Layer.provideMerge(Layer.mergeAll(McpChangesLive, McpManagementLiveModule.McpManagementLive)),
    Layer.provideMerge(Layer.mergeAll(UpstreamToolsLive, SecretRequestsLive)),
    Layer.provideMerge(AccessGrantsLive),
    Layer.provideMerge(BackgroundCallsLive),
    Layer.provideMerge(
      Layer.mergeAll(
        UpstreamCredentialsLive,
        UpstreamProbeLive,
        ApprovalsLive,
        AuditLogLive,
        SkillsServingLive,
        LocalSkillsLive,
        SystemPromptsLive,
      ),
    ),
    Layer.provideMerge(SkillSourcesLive),
    Layer.provideMerge(SkillStoreLive),
    Layer.provideMerge(GitLive),
    Layer.provideMerge(Layer.mergeAll(HarnessAuthLive, ConfigurationLive)),
    Layer.provideMerge(Layer.mergeAll(ClientsLive, OrganizationsLive, McpContextsLive, networkGuard, McpHttpLive)),
    // Repositories: the only modules that query the database.
    Layer.provideMerge(
      Layer.mergeAll(
        TransactionsLive,
        CredentialStoreLive,
        UpstreamOAuthStoreLive,
        ServerSecretStoreLive,
        SecretRequestStoreLive,
        SkillSourceStoreLive,
        SkillVersionStoreLive,
        ApprovalStoreLive,
        AuditStoreLive,
        AuthStoreLive,
        BackgroundCallStoreLive,
        ClientStoreLive,
        McpContextStoreLive,
        ResourceStoreLive,
        BundleStoreLive,
        ContextStoreLive,
        CapturedPromptStoreLive,
        RuleStoreLive,
        ConfigRevisionStoreLive,
        EventLogStoreLive,
      ),
    ),
  );

export const layerServices = layerServicesWith(NetworkGuardLive);

const layerApi = HttpApiBuilder.layer(HubApi.HubApi, { openapiPath: "/api/openapi.json" }).pipe(
  Layer.provide([
    SystemHandlers.layer,
    AccountHandlers.layer,
    OrganizationHandlers.layer,
    OAuthHandlers.layer,
    ConfigurationHandlers.layer,
    UpstreamHandlers.layer,
    SkillsHandlers.layer,
    SystemPromptHandlers.layer,
  ]),
  Layer.provide(AuthenticationLive),
);

/**
 * Every route the server answers, without the HTTP listener, so tests can mount it on a test server: the API, Better
 * Auth's routes and the MCP endpoint.
 */
export const layerRoutesWith = <E, R>(networkGuard: Layer.Layer<NetworkGuard.NetworkGuard, E, R>) =>
  Layer.mergeAll(layerApi, Auth.routes, McpEndpoint.routes, UpstreamHandlers.callback).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          return McpServerLive({ name: "agx-hub", version: config.version });
        }),
      ),
    ),
    Layer.provide(layerServicesWith(networkGuard)),
  );

export const layerRoutes = layerRoutesWith(NetworkGuardLive);

/** The server with the built web app beside its routes, and its background workers: skill auto-updater, background call sweeper, and cleanup. */
export const layer = Layer.mergeAll(
  HttpRouter.serve(Layer.merge(layerRoutes, WebApp.routes)),
  SkillUpdater.layer.pipe(Layer.provide(layerServices)),
  BackgroundCallSweeperLive.pipe(Layer.provide(layerServices)),
  CleanupLive,
);

export type { ServerConfig };
