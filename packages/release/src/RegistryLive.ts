import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Repository from "./Repository.ts";
import { Registry, RegistryError } from "./Registry.ts";

export const host = Repository.registry;

// What a multi-platform push writes (an index), and what a single image is, in either format.
const manifestTypes = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const Token = Schema.Struct({ token: Schema.String });
const Manifest = Schema.Struct({
  manifests: Schema.optional(Schema.Array(Schema.Struct({ digest: Schema.String }))),
});

export const makeRegistry = Effect.fn("makeRegistry")(function* () {
  const repository = yield* Repository.config;
  const githubToken = yield* Repository.token;
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("user-agent", "agx-release")),
    HttpClient.filterStatusOk,
  );
  const image = Repository.imagePath(repository);

  // ghcr.io trades the GitHub token (as a password, under any user name) for a pull token of the image's scope.
  const pullToken = yield* Effect.cached(
    HttpClientRequest.get(`https://${host}/token`).pipe(
      HttpClientRequest.setUrlParams({ service: host, scope: `repository:${image}:pull` }),
      HttpClientRequest.basicAuth("agx-release", githubToken),
      http.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Token)),
      Effect.map((body) => body.token),
      Effect.catchTag(["HttpClientError", "SchemaError"], (cause) =>
        Effect.fail(new RegistryError({ reference: `${host}/${image}`, cause })),
      ),
    ),
  );

  const childDigests = (digest: string) =>
    pullToken.pipe(
      Effect.flatMap((token) =>
        HttpClientRequest.get(`https://${host}/v2/${image}/manifests/${digest}`).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.accept(manifestTypes),
          http.execute,
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Manifest)),
          Effect.catchTag(["HttpClientError", "SchemaError"], (cause) =>
            Effect.fail(new RegistryError({ reference: `${host}/${image}@${digest}`, cause })),
          ),
        ),
      ),
      Effect.map((manifest) => (manifest.manifests ?? []).map((child) => child.digest)),
    );

  return Registry.of({ childDigests });
});

export const RegistryLive = Layer.effect(Registry, makeRegistry());
