import * as HubApi from "@agx-hub/domain/HubApi";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

/** The typed client of the agx hub HTTP API. Requests are relative, so they go to the origin that served the app. */
export class HubClient extends Context.Service<HubClient, HttpApiClient.ForApi<typeof HubApi.HubApi>>()(
  "@agx-hub/web/api/HubClient",
) {}

export const make = Effect.fn("HubClient.make")(function* () {
  return HubClient.of(yield* HttpApiClient.make(HubApi.HubApi));
});

export const layer = Layer.effect(HubClient, make()).pipe(Layer.provide(FetchHttpClient.layer));

/** The real client over a given transport, for tests that answer requests in memory. */
export const layerTest = (httpClient: HttpClient.HttpClient) =>
  Layer.effect(HubClient, make()).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)));
