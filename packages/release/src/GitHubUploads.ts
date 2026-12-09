import * as Context from "effect/Context";
import type * as HttpClient from "effect/http/HttpClient";

/**
 * An `HttpClient` on GitHub's uploads host that sends the credential and the API's headers. A release's `upload_url`
 * names the host, so requests carry absolute URLs.
 */
export class GitHubUploads extends Context.Service<GitHubUploads, HttpClient.HttpClient>()(
  "agx-release/GitHubUploads",
) {}
