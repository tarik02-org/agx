import { describe, expect, it } from "@effect/vitest";
import { QueryClient } from "@tanstack/react-query";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ApiQuery from "../src/api/ApiQuery.ts";
import { HubClientTest } from "../src/api/HubClientTest.ts";

// The app sends relative URLs that the browser resolves against its origin; tests have no origin, so they get one.
const answering = (body: { readonly status: string; readonly version?: string }) =>
  HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)))).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl("http://agx-hub.test")),
  );

const queriesOver = (httpClient: HttpClient.HttpClient) =>
  Effect.acquireRelease(
    Effect.sync(() => ManagedRuntime.make(HubClientTest(httpClient))),
    (runtime) => runtime.disposeEffect,
  ).pipe(Effect.map(ApiQuery.make));

describe("ApiQuery", () => {
  it.effect("resolves a query with the decoded response", () =>
    Effect.gen(function* () {
      const queries = yield* queriesOver(answering({ status: "ok", version: "1.2.3" }));
      const options = queries.options(["health"], (client) => client.system.health());
      const data = yield* Effect.promise(() => new QueryClient().fetchQuery(options));
      expect(data).toEqual({ status: "ok", version: "1.2.3" });
    }),
  );

  it.effect("rejects with the typed failure itself, not a wrapper", () =>
    Effect.gen(function* () {
      const queries = yield* queriesOver(answering({ status: "down" }));
      yield* Effect.promise(() =>
        expect(
          new QueryClient().fetchQuery(queries.options(["health"], (client) => client.system.health())),
        ).rejects.toHaveProperty("_tag", "SchemaError"),
      );
    }),
  );
});
