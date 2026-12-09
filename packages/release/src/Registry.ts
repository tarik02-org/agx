import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Credential from "./Credential.ts";
import * as Responses from "./Responses.ts";
import * as UrlPath from "./UrlPath.ts";
import { RegistryClient } from "./RegistryClient.ts";

/** The container registry's (OCI distribution) API, for an image path such as `acme/agx-hub`. */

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

const ok = <A, I, RD>(schema: Schema.Codec<A, I, RD>) => {
  const decode = HttpClientResponse.schemaBodyJson(schema);
  return (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.matchStatus(response, { "2xx": (success) => decode(success), orElse: Responses.unexpected });
};

const decodeToken = ok(Token);
const decodeManifest = ok(Manifest);

/** A token to pull `image` with, which the registry's token service trades for the client's credential. */
export const pullToken = Effect.fn("Registry.pullToken")(function* (service: string, image: string) {
  const http = yield* RegistryClient;
  const body = yield* http
    .get("/token", { urlParams: { service, scope: `repository:${image}:pull` } })
    .pipe(Effect.flatMap(decodeToken));
  return Redacted.make(body.token);
});

/**
 * The digests of the manifests an index lists (its platform images and attestations), none for a single image's
 * manifest.
 */
export const childDigests = Effect.fn("Registry.childDigests")(function* (
  image: string,
  digest: string,
  token: Redacted.Redacted,
) {
  const http = (yield* RegistryClient).pipe(
    HttpClient.mapRequest(Credential.authorize(Credential.Credential.Bearer({ token }))),
  );
  const manifest = yield* http
    .get(UrlPath.make`/v2/${UrlPath.segments(image)}/manifests/${digest}`, { accept: manifestTypes })
    .pipe(Effect.flatMap(decodeManifest));
  return (manifest.manifests ?? []).map((child) => child.digest);
});
