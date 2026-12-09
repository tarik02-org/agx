import * as HubApi from "@agx-hub/domain/HubApi";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { HubClient } from "./HubClient.ts";

/** The real client over a given transport, for tests that answer requests in memory. */
export const HubClientTest = (httpClient: HttpClient.HttpClient) =>
  Layer.effect(HubClient, Effect.map(HttpApiClient.make(HubApi.HubApi), HubClient.of)).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
  );
