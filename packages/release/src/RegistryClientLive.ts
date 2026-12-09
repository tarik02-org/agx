import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Credential from "./Credential.ts";
import { RegistryClient } from "./RegistryClient.ts";

export interface RegistryClientOptions {
  /** `https://ghcr.io`. */
  readonly baseUrl: string;
  readonly credential: Credential.Credential;
}

export const makeRegistryClient = Effect.fn("makeRegistryClient")(function* (options: RegistryClientOptions) {
  const http = yield* HttpClient.HttpClient;
  return RegistryClient.of(
    http.pipe(
      HttpClient.mapRequest((request) =>
        request.pipe(
          HttpClientRequest.prependUrl(options.baseUrl),
          Credential.authorize(options.credential),
          HttpClientRequest.setHeader("user-agent", "agx-release"),
        ),
      ),
    ),
  );
});

export const RegistryClientLive = (options: RegistryClientOptions) =>
  Layer.effect(RegistryClient, makeRegistryClient(options));
