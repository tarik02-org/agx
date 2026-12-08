// @effect-diagnostics nodeBuiltinImport:off experimentalApiUsage:off
// The process entry point is the one place the Node listener is created; everything else stays platform-neutral.
// `NodeDns` is marked experimental; it is the resolver Effect has.
import * as NodeDns from "@effect/platform-node/NodeDns";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { createServer } from "node:http";
import * as Auth from "./Auth.ts";
import * as AuthConfig from "./AuthConfig.ts";
import * as BlobStore from "./BlobStore.ts";
import * as Database from "./Database.ts";
import * as Encryption from "./Encryption.ts";
import * as EventBus from "./EventBus.ts";
import * as MasterKey from "./MasterKey.ts";
import * as Server from "./Server.ts";
import * as ServerConfig from "./ServerConfig.ts";

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return NodeHttpServer.layer(createServer, { host: config.host, port: config.port });
  }),
);

/**
 * The PostgreSQL pool, migrated (`Auth.migrate`: Better Auth's tables and the Effect migrations); and the event bus replicas share over it (`LISTEN`/`NOTIFY`).
 */
const layerDatabase = EventBus.layerPg.pipe(
  Layer.provideMerge(Auth.layerMigrations),
  Layer.provideMerge(Database.layerClient),
);

/** Built at startup, so a missing or malformed master key fails fast. */
const layerEncryption = Encryption.layer.pipe(Layer.provide(MasterKey.layer));

/**
 * Node's child processes (`git`), files and paths, `fetch` for upstream servers, and the system
 * resolver `NetworkGuard` checks host names with.
 */
const layerPlatform = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, NodeDns.layer);

Server.layer.pipe(
  Layer.provide(layerHttpServer),
  Layer.provide(Auth.layer),
  Layer.provideMerge(BlobStore.layer),
  Layer.provide(Layer.mergeAll(layerDatabase, layerEncryption, layerPlatform)),
  Layer.provide(Layer.mergeAll(ServerConfig.layer, AuthConfig.layer)),
  Layer.launch,
  NodeRuntime.runMain,
);
