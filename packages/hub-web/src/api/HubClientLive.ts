import * as HubApi from "@agx-hub/domain/HubApi";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { HubClient } from "./HubClient.ts";

export const makeHubClient = Effect.fn("makeHubClient")(function* () {
  return HubClient.of(yield* HttpApiClient.make(HubApi.HubApi));
});

export const HubClientLive = Layer.effect(HubClient, makeHubClient()).pipe(Layer.provide(FetchHttpClient.layer));
