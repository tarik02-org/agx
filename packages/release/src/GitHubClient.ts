import * as Context from "effect/Context";
import type * as HttpClient from "effect/http/HttpClient";

/** An `HttpClient` on GitHub's REST API (`GITHUB_API_URL`) that sends the credential and the API's headers. */
export class GitHubClient extends Context.Service<GitHubClient, HttpClient.HttpClient>()("agx-release/GitHubClient") {}
