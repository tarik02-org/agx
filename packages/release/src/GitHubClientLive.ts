import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Credential from "./Credential.ts";
import { GitHubClient } from "./GitHubClient.ts";

export interface GitHubClientOptions {
  /** `https://api.github.com`. */
  readonly baseUrl: string;
  readonly credential: Credential.Credential;
}

/** The headers every request to GitHub's API carries. */
export const apiHeaders = HttpClientRequest.setHeaders({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "agx-release",
});

export const makeGitHubClient = Effect.fn("makeGitHubClient")(function* (options: GitHubClientOptions) {
  const http = yield* HttpClient.HttpClient;
  return GitHubClient.of(
    http.pipe(
      HttpClient.mapRequest((request) =>
        request.pipe(
          HttpClientRequest.prependUrl(options.baseUrl),
          Credential.authorize(options.credential),
          apiHeaders,
        ),
      ),
    ),
  );
});

export const GitHubClientLive = (options: GitHubClientOptions) => Layer.effect(GitHubClient, makeGitHubClient(options));
