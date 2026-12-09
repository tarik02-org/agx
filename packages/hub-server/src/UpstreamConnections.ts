/**
 * A member's connections: their personal credentials for the servers that allow a personal method, made, renamed,
 * removed and signed in from the server, and the static OAuth client secrets those servers' methods sign in with.
 */
import * as Context from "effect/Context";
import type * as UpstreamCredentials from "./UpstreamCredentials.ts";

type Facade = UpstreamCredentials.UpstreamCredentials["Service"];

export class UpstreamConnections extends Context.Service<
  UpstreamConnections,
  {
    readonly connections: Facade["connections"];
    readonly connect: Facade["connect"];
    readonly rename: Facade["renameConnection"];
    readonly reorder: Facade["reorderConnections"];
    readonly disconnect: Facade["disconnect"];
    readonly authorize: Facade["authorizeConnection"];
    readonly setClientSecret: Facade["setClientSecret"];
  }
>()("@agx-hub/server/UpstreamConnections") {}
