import * as Layer from "effect/Layer";
import type * as Etag from "effect/http/Etag";
import type * as HttpPlatform from "effect/http/HttpPlatform";
import type * as HttpServer from "effect/http/HttpServer";
import { AuthLive, layerMigrations } from "./AuthLive.ts";
import { BlobStoreLive } from "./BlobStoreLive.ts";
import * as Database from "./Database.ts";
import { EncryptionLive } from "./EncryptionLive.ts";
import { EventBusLive } from "./EventBusLive.ts";
import { MasterKeyLive } from "./MasterKeyLive.ts";
import * as Server from "./Server.ts";

/**
 * The PostgreSQL pool, migrated (`AuthLive.migrate`: Better Auth's tables and the Effect migrations); and the event bus
 * replicas share over it (`LISTEN`/`NOTIFY`).
 */
const layerDatabase = EventBusLive.pipe(Layer.provideMerge(layerMigrations), Layer.provideMerge(Database.layerClient));

/** Built at startup, so a missing or malformed master key fails fast. */
const layerEncryption = EncryptionLive.pipe(Layer.provide(MasterKeyLive));

export interface Options<E, R> {
  /** The listener, with the platform services it brings. Built last, so nothing is served before the database is migrated. */
  readonly httpServer: Layer.Layer<HttpServer.HttpServer | HttpPlatform.HttpPlatform | Etag.Generator, E, R>;
}

/**
 * The hub's live services behind its HTTP server. The entry point supplies the HTTP server, the platform and the
 * configuration (`ServerConfig`, `AuthConfig`).
 */
export const HubLive = <E, R>(options: Options<E, R>) =>
  Server.layer.pipe(
    Layer.provide(options.httpServer),
    Layer.provide(AuthLive),
    Layer.provideMerge(BlobStoreLive),
    Layer.provide(Layer.mergeAll(layerDatabase, layerEncryption)),
  );
