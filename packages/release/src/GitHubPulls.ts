import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as GitHubApi from "./GitHubApi.ts";
import type * as Repository from "./Repository.ts";
import * as UrlPath from "./UrlPath.ts";
import { GitHubClient } from "./GitHubClient.ts";

/** A repository's pull requests. */

export const PullRequest = Schema.Struct({
  number: Schema.Int,
  state: Schema.String,
  title: Schema.String,
  head: Schema.Struct({
    sha: Schema.String,
    ref: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
});
export type PullRequest = typeof PullRequest.Type;

const Numbered = Schema.Array(Schema.Struct({ number: Schema.Int }));

const decodePullRequest = GitHubApi.json(PullRequest);
const decodePullRequests = GitHubApi.json(Schema.Array(PullRequest));
const decodeNumbered = GitHubApi.json(Numbered);

export const get = Effect.fn("GitHubPulls.get")(function* (repository: Repository.Repository, number: number) {
  const http = yield* GitHubClient;
  return yield* http
    .get(UrlPath.make`${GitHubApi.repositoryPath(repository)}/pulls/${number}`)
    .pipe(Effect.flatMap(decodePullRequest));
});

/** The numbers of the repository's open pull requests. */
export const listOpen = Effect.fn("GitHubPulls.listOpen")(function* (repository: Repository.Repository) {
  const pulls = yield* GitHubApi.all(
    UrlPath.make`${GitHubApi.repositoryPath(repository)}/pulls`,
    { state: "open", per_page: "100" },
    decodeNumbered,
  );
  return pulls.map((pull) => pull.number);
});

/** The open pull request from one of the repository's own branches, if any. */
export const openFrom = Effect.fn("GitHubPulls.openFrom")(function* (
  repository: Repository.Repository,
  branch: string,
) {
  const http = yield* GitHubClient;
  const pulls = yield* http
    .get(UrlPath.make`${GitHubApi.repositoryPath(repository)}/pulls`, {
      urlParams: { state: "open", head: `${repository.owner}:${branch}` },
    })
    .pipe(Effect.flatMap(decodePullRequests));
  return Option.fromNullishOr(pulls[0]);
});

export const create = Effect.fn("GitHubPulls.create")(function* (
  repository: Repository.Repository,
  input: { readonly head: string; readonly base: string; readonly title: string; readonly body: string },
) {
  const http = yield* GitHubClient;
  return yield* HttpClientRequest.post(UrlPath.make`${GitHubApi.repositoryPath(repository)}/pulls`).pipe(
    HttpClientRequest.bodyJsonUnsafe(input),
    http.execute,
    Effect.flatMap(decodePullRequest),
  );
});

export const update = Effect.fn("GitHubPulls.update")(function* (
  repository: Repository.Repository,
  number: number,
  input: { readonly title?: string; readonly body?: string; readonly state?: "open" | "closed" },
) {
  const http = yield* GitHubClient;
  return yield* HttpClientRequest.patch(UrlPath.make`${GitHubApi.repositoryPath(repository)}/pulls/${number}`).pipe(
    HttpClientRequest.bodyJsonUnsafe(input),
    http.execute,
    Effect.flatMap(decodePullRequest),
  );
});

/** The pull request a commit came in with, if any. */
export const ofCommit = Effect.fn("GitHubPulls.ofCommit")(function* (repository: Repository.Repository, sha: string) {
  const http = yield* GitHubClient;
  const pulls = yield* http
    .get(UrlPath.make`${GitHubApi.repositoryPath(repository)}/commits/${sha}/pulls`)
    .pipe(Effect.flatMap(decodeNumbered));
  return Option.map(Option.fromNullishOr(pulls[0]), (pull) => pull.number);
});
