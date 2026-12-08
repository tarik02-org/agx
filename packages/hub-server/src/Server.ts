import { HubApi } from "@agx-hub/domain";
import { McpServer } from "@agx-hub/mcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as AccessGrants from "./AccessGrants.ts";
import * as AccountHandlers from "./AccountHandlers.ts";
import * as ApiTokens from "./ApiTokens.ts";
import * as Auth from "./Auth.ts";
import * as Authentication from "./Authentication.ts";
import * as Configuration from "./Configuration.ts";
import * as Cleanup from "./Cleanup.ts";
import * as ConfigurationHandlers from "./ConfigurationHandlers.ts";
import * as HarnessAuth from "./HarnessAuth.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as Machines from "./Machines.ts";
import * as McpChanges from "./McpChanges.ts";
import * as McpContexts from "./McpContexts.ts";
import * as McpEndpoint from "./McpEndpoint.ts";
import * as McpManagement from "./McpManagement.ts";
import * as NetworkGuard from "./NetworkGuard.ts";
import * as OAuthHandlers from "./OAuthHandlers.ts";
import * as OrganizationHandlers from "./OrganizationHandlers.ts";
import * as Organizations from "./Organizations.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as Git from "./Git.ts";
import * as SkillSources from "./SkillSources.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SkillsHandlers from "./SkillsHandlers.ts";
import * as SkillsServing from "./SkillsServing.ts";
import * as SkillUpdater from "./SkillUpdater.ts";
import * as SystemHandlers from "./SystemHandlers.ts";
import * as ToolCalls from "./ToolCalls.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamHandlers from "./UpstreamHandlers.ts";
import * as UpstreamProbe from "./UpstreamProbe.ts";
import * as UpstreamTools from "./UpstreamTools.ts";
import * as WebApp from "./WebApp.ts";

/**
 * The services the routes run on, over a migrated database (`SqlClient`), Better Auth (`Auth`), the master key
 * (`Encryption`), the `HttpClient` upstream servers are reached with, the blob store and platform (`git`, files)
 * skill imports use, and the `EventBus` replicas share changes on.
 */
export const layerServices = Layer.mergeAll(McpChanges.layer, McpManagement.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(UpstreamTools.layer, SecretRequests.layer)),
  Layer.provideMerge(AccessGrants.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      UpstreamCredentials.layer,
      UpstreamProbe.layer,
      ToolCalls.layer,
      SkillsServing.layer,
      LocalSkills.layer,
    ),
  ),
  Layer.provideMerge(SkillSources.layer),
  Layer.provideMerge(SkillStore.layer),
  Layer.provideMerge(Git.layerConfig),
  Layer.provideMerge(Layer.mergeAll(HarnessAuth.layer, Configuration.layer)),
  Layer.provideMerge(ApiTokens.layer),
  Layer.provideMerge(Layer.mergeAll(Machines.layer, Organizations.layer, McpContexts.layer, NetworkGuard.layer)),
);

const layerApi = HttpApiBuilder.layer(HubApi.HubApi, { openapiPath: "/api/openapi.json" }).pipe(
  Layer.provide([
    SystemHandlers.layer,
    AccountHandlers.layer,
    OrganizationHandlers.layer,
    OAuthHandlers.layer,
    ConfigurationHandlers.layer,
    UpstreamHandlers.layer,
    SkillsHandlers.layer,
  ]),
  Layer.provide(Authentication.layer),
);

/**
 * Every route the server answers, without the HTTP listener, so tests can mount it on a test server: the API, Better
 * Auth's routes and the MCP endpoint.
 */
export const layerRoutes = Layer.mergeAll(layerApi, Auth.routes, McpEndpoint.routes, UpstreamHandlers.callback).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        return McpServer.layer({ name: "agx-hub", version: config.version });
      }),
    ),
  ),
  Layer.provide(layerServices),
);

/** The server with the built web app beside its routes, and its background workers: the skill auto-updater and cleanup. */
export const layer = Layer.mergeAll(
  HttpRouter.serve(Layer.merge(layerRoutes, WebApp.routes)),
  SkillUpdater.layer.pipe(Layer.provide(layerServices)),
  Cleanup.layer,
);

export type { ServerConfig };
