import * as NodeDns from "@effect/platform-node/NodeDns";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { createServer } from "node:http";
import { AuthConfigLive } from "./AuthConfigLive.ts";
import { HubLive } from "./runtime.ts";
import * as ServerConfig from "./ServerConfig.ts";
import { ServerConfigLive } from "./ServerConfigLive.ts";

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return NodeHttpServer.layer(createServer, { host: config.host, port: config.port });
  }),
);

/**
 * Node's child processes (`git`), files and paths, `fetch` for upstream servers, and the system
 * resolver `NetworkGuard` checks host names with.
 */
const layerPlatform = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, NodeDns.layer);

HubLive({ httpServer: layerHttpServer }).pipe(
  Layer.provide(layerPlatform),
  Layer.provide(Layer.mergeAll(ServerConfigLive, AuthConfigLive)),
  Layer.launch,
  NodeRuntime.runMain,
);
