import * as Context from "effect/Context";
import type * as HttpClient from "effect/http/HttpClient";

/**
 * An `HttpClient` on the container registry (`https://ghcr.io`) that sends the GitHub credential, which its token
 * service takes; a request with a pull token pipes its own `authorize` on top.
 */
export class RegistryClient extends Context.Service<RegistryClient, HttpClient.HttpClient>()(
  "agx-release/RegistryClient",
) {}
