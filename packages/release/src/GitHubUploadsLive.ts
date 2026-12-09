import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as Credential from "./Credential.ts";
import { apiHeaders } from "./GitHubClientLive.ts";
import { GitHubUploads } from "./GitHubUploads.ts";

export interface GitHubUploadsOptions {
  readonly credential: Credential.Credential;
}

export const makeGitHubUploads = Effect.fn("makeGitHubUploads")(function* (options: GitHubUploadsOptions) {
  const http = yield* HttpClient.HttpClient;
  return GitHubUploads.of(
    http.pipe(HttpClient.mapRequest((request) => request.pipe(Credential.authorize(options.credential), apiHeaders))),
  );
});

export const GitHubUploadsLive = (options: GitHubUploadsOptions) =>
  Layer.effect(GitHubUploads, makeGitHubUploads(options));
