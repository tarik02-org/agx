import * as HubApi from "@agx-hub/domain/HubApi";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Auth from "./Auth.ts";
import * as ServerConfig from "./ServerConfig.ts";

export const layer = HttpApiBuilder.group(HubApi.HubApi, "system", (handlers) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const auth = yield* Auth.Auth;
    return handlers
      .handle("health", () => Effect.succeed({ status: "ok" as const, version: config.version }))
      .handle("signInOptions", () => Effect.succeed(auth.signInOptions));
  }),
);
