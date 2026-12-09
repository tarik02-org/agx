import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as GitHubApi from "./GitHubApi.ts";
import type * as Repository from "./Repository.ts";
import * as Responses from "./Responses.ts";
import * as UrlPath from "./UrlPath.ts";
import { GitHubClient } from "./GitHubClient.ts";

/**
 * A repository's Git database through the API: references (`heads/<branch>`, `tags/<tag>`), commits and trees. A commit
 * made through the API is the token's (a GitHub App's commits are verified).
 */

const Ref = Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) });
const Commit = Schema.Struct({ sha: Schema.String, tree: Schema.Struct({ sha: Schema.String }) });
const Sha = Schema.Struct({ sha: Schema.String });
const Commits = Schema.Array(Schema.Struct({ sha: Schema.String }));

const decodeRef = GitHubApi.json(Ref);
const decodeCommit = GitHubApi.json(Commit);
const decodeSha = GitHubApi.json(Sha);
const decodeCommits = GitHubApi.json(Commits);

/** A file of a commit made through the API: its new contents, or `null` to delete it. */
export interface FileChange {
  readonly path: string;
  readonly content: string | null;
}

/** The commit a reference (`heads/master`) points at. */
export const getRef = Effect.fn("GitHubGit.getRef")(function* (repository: Repository.Repository, ref: string) {
  const http = yield* GitHubClient;
  const found = yield* http
    .get(UrlPath.make`${GitHubApi.repositoryPath(repository)}/git/ref/${UrlPath.segments(ref)}`)
    .pipe(Effect.flatMap(decodeRef));
  return found.object.sha;
});

export const createRef = Effect.fn("GitHubGit.createRef")(function* (
  repository: Repository.Repository,
  ref: string,
  sha: string,
) {
  const http = yield* GitHubClient;
  return yield* HttpClientRequest.post(UrlPath.make`${GitHubApi.repositoryPath(repository)}/git/refs`).pipe(
    HttpClientRequest.bodyJsonUnsafe({ ref: `refs/${ref}`, sha }),
    http.execute,
    Effect.flatMap(GitHubApi.ok),
  );
});

/** Points a reference at `sha`, forced: fails with `NotFound` or `Unprocessable` when there is no such reference. */
export const updateRef = Effect.fn("GitHubGit.updateRef")(function* (
  repository: Repository.Repository,
  ref: string,
  sha: string,
) {
  const http = yield* GitHubClient;
  return yield* HttpClientRequest.patch(
    UrlPath.make`${GitHubApi.repositoryPath(repository)}/git/refs/${UrlPath.segments(ref)}`,
  ).pipe(
    HttpClientRequest.bodyJsonUnsafe({ sha, force: true }),
    http.execute,
    Effect.flatMap(
      HttpClientResponse.matchStatus({
        "2xx": () => Effect.void,
        404: Responses.notFound,
        422: Responses.unprocessable,
        orElse: Responses.unexpected,
      }),
    ),
  );
});

export const deleteRef = Effect.fn("GitHubGit.deleteRef")(function* (repository: Repository.Repository, ref: string) {
  const http = yield* GitHubClient;
  return yield* http.del(UrlPath.make`${GitHubApi.repositoryPath(repository)}/git/refs/${UrlPath.segments(ref)}`).pipe(
    Effect.flatMap(
      HttpClientResponse.matchStatus({
        "2xx": () => Effect.void,
        404: Responses.notFound,
        orElse: Responses.unexpected,
      }),
    ),
  );
});

export const getCommit = Effect.fn("GitHubGit.getCommit")(function* (repository: Repository.Repository, sha: string) {
  const http = yield* GitHubClient;
  return yield* http
    .get(UrlPath.make`${GitHubApi.repositoryPath(repository)}/git/commits/${sha}`)
    .pipe(Effect.flatMap(decodeCommit));
});

/** A tree of `changes` on top of `baseTree`; its sha. */
export const createTree = Effect.fn("GitHubGit.createTree")(function* (
  repository: Repository.Repository,
  baseTree: string,
  changes: ReadonlyArray<FileChange>,
) {
  const http = yield* GitHubClient;
  const tree = yield* HttpClientRequest.post(UrlPath.make`${GitHubApi.repositoryPath(repository)}/git/trees`).pipe(
    HttpClientRequest.bodyJsonUnsafe({
      base_tree: baseTree,
      tree: changes.map((change) =>
        change.content === null
          ? { path: change.path, mode: "100644", type: "blob", sha: null }
          : { path: change.path, mode: "100644", type: "blob", content: change.content },
      ),
    }),
    http.execute,
    Effect.flatMap(decodeSha),
  );
  return tree.sha;
});

/** A commit of `tree` on `parents`; its sha. */
export const createCommit = Effect.fn("GitHubGit.createCommit")(function* (
  repository: Repository.Repository,
  input: { readonly message: string; readonly tree: string; readonly parents: ReadonlyArray<string> },
) {
  const http = yield* GitHubClient;
  const commit = yield* HttpClientRequest.post(UrlPath.make`${GitHubApi.repositoryPath(repository)}/git/commits`).pipe(
    HttpClientRequest.bodyJsonUnsafe(input),
    http.execute,
    Effect.flatMap(decodeSha),
  );
  return commit.sha;
});

/** The shas of the commits on `branch` that touched `path`, newest first, all pages. */
export const commitsTouching = Effect.fn("GitHubGit.commitsTouching")(function* (
  repository: Repository.Repository,
  path: string,
  branch: string,
) {
  const commits = yield* GitHubApi.all(
    UrlPath.make`${GitHubApi.repositoryPath(repository)}/commits`,
    { path, sha: branch, per_page: "100" },
    decodeCommits,
  );
  return commits.map((commit) => commit.sha);
});
