import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Repository from "./Repository.ts";
import * as Retention from "./Retention.ts";
import { GitHub, GitHubError, PackageNotFound, PullRequest, Release } from "./GitHub.ts";
import type { FileChange, ReleaseInput } from "./GitHub.ts";

const Owner = Schema.Struct({ type: Schema.String });
const Numbered = Schema.Array(Schema.Struct({ number: Schema.Int }));
const Commits = Schema.Array(Schema.Struct({ sha: Schema.String }));
const Ref = Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) });
const GitCommit = Schema.Struct({ sha: Schema.String, tree: Schema.Struct({ sha: Schema.String }) });
const Sha = Schema.Struct({ sha: Schema.String });

const describe = (request: HttpClientRequest.HttpClientRequest) => `${request.method} ${request.url}`;

const decode =
  <A, I>(request: HttpClientRequest.HttpClientRequest, schema: Schema.Codec<A, I>) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError((cause) => new GitHubError({ request: describe(request), description: cause.message, cause })),
    );

const releaseBody = (input: ReleaseInput) => ({
  tag_name: input.tag,
  target_commitish: input.target,
  name: input.title,
  body: input.notes,
  prerelease: input.prerelease,
});

export const makeGitHub = Effect.fn("makeGitHub")(function* () {
  const repository = yield* Repository.config;
  const token = yield* Repository.token;
  const apiUrl = yield* Config.String("GITHUB_API_URL").pipe(Config.withDefault("https://api.github.com"));
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders({
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "agx-release",
        }),
      ),
    ),
  );
  const url = (path: string) => `${apiUrl}/${path}`;
  const repo = `repos/${repository.owner}/${repository.name}`;

  /** Sends the request and succeeds with a 2xx response; any other status fails with the body as description. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(request).pipe(
      Effect.mapError((cause) => new GitHubError({ request: describe(request), description: cause.message, cause })),
      Effect.filterOrElse(
        (response) => response.status >= 200 && response.status < 300,
        (response) =>
          response.text.pipe(
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((body) =>
              Effect.fail(
                new GitHubError({
                  request: describe(request),
                  status: response.status,
                  description: body,
                  cause: undefined,
                }),
              ),
            ),
          ),
      ),
    );

  const json = <A, I>(request: HttpClientRequest.HttpClientRequest, schema: Schema.Codec<A, I>) =>
    send(request).pipe(Effect.flatMap(decode(request, schema)));

  /** Every page of a list, following each response's `Link: <…>; rel="next"`. */
  const getAll = Effect.fnUntraced(function* <A, I>(path: string, schema: Schema.Codec<ReadonlyArray<A>, I>) {
    const items: Array<A> = [];
    let next = Option.some(url(path));
    while (Option.isSome(next)) {
      const request = HttpClientRequest.get(next.value);
      const response = yield* send(request);
      items.push(...(yield* decode(request, schema)(response)));
      next = Option.map(HttpClientResponse.link(response, "next"), (link) => link.href);
    }
    return items;
  });

  /** Deletes what `request` names; a 404 means it is gone already. */
  const remove = (request: HttpClientRequest.HttpClientRequest) =>
    send(request).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.void,
      ),
    );

  const releases = getAll(`${repo}/releases?per_page=100`, Schema.Array(Release));

  const createDraftRelease = (input: ReleaseInput) =>
    json(
      HttpClientRequest.post(url(`${repo}/releases`)).pipe(
        HttpClientRequest.bodyJsonUnsafe({ ...releaseBody(input), draft: true }),
      ),
      Release,
    );

  const updateRelease = (id: number, input: ReleaseInput) =>
    json(
      HttpClientRequest.patch(url(`${repo}/releases/${id}`)).pipe(HttpClientRequest.bodyJsonUnsafe(releaseBody(input))),
      Release,
    );

  const publishRelease = (id: number, latest: boolean) =>
    json(
      HttpClientRequest.patch(url(`${repo}/releases/${id}`)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          draft: false,
          make_latest: latest ? "true" : "false",
        }),
      ),
      Release,
    );

  const uploadAsset = (release: Release, name: string, content: Uint8Array) => {
    // `upload_url` is a URI template: `…/assets{?name,label}`.
    const base = release.upload_url.replace(/\{.*\}$/, "");
    return send(
      HttpClientRequest.post(base).pipe(
        HttpClientRequest.setUrlParam("name", name),
        HttpClientRequest.bodyUint8Array(content, "application/octet-stream"),
      ),
    ).pipe(Effect.asVoid);
  };

  const deleteAsset = (id: number) => remove(HttpClientRequest.delete(url(`${repo}/releases/assets/${id}`)));
  const deleteRelease = (id: number) => remove(HttpClientRequest.delete(url(`${repo}/releases/${id}`)));
  const deleteTag = (tag: string) =>
    remove(HttpClientRequest.delete(url(`${repo}/git/refs/tags/${encodeURIComponent(tag)}`)));

  const pullRequest = (number: number) => json(HttpClientRequest.get(url(`${repo}/pulls/${number}`)), PullRequest);

  const openPullRequests = getAll(`${repo}/pulls?state=open&per_page=100`, Numbered).pipe(
    Effect.map((pulls) => pulls.map((pull) => pull.number)),
  );

  const openPullRequestFrom = (branch: string) =>
    json(
      HttpClientRequest.get(url(`${repo}/pulls`)).pipe(
        HttpClientRequest.setUrlParams({ state: "open", head: `${repository.owner}:${branch}` }),
      ),
      Schema.Array(PullRequest),
    ).pipe(Effect.map((pulls) => Option.fromNullishOr(pulls[0])));

  const createPullRequest = (input: {
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
  }) => json(HttpClientRequest.post(url(`${repo}/pulls`)).pipe(HttpClientRequest.bodyJsonUnsafe(input)), PullRequest);

  const updatePullRequest = (
    number: number,
    input: { readonly title?: string; readonly body?: string; readonly state?: "open" | "closed" },
  ) =>
    json(
      HttpClientRequest.patch(url(`${repo}/pulls/${number}`)).pipe(HttpClientRequest.bodyJsonUnsafe(input)),
      PullRequest,
    );

  const pullRequestOfCommit = (sha: string) =>
    json(HttpClientRequest.get(url(`${repo}/commits/${sha}/pulls`)), Numbered).pipe(
      Effect.map((pulls) => Option.map(Option.fromNullishOr(pulls[0]), (pull) => pull.number)),
    );

  const commitAdding = (path: string, branch: string) =>
    getAll(`${repo}/commits?${new URLSearchParams({ path, sha: branch, per_page: "100" }).toString()}`, Commits).pipe(
      Effect.map((commits) => Option.map(Option.fromNullishOr(commits.at(-1)), (commit) => commit.sha)),
    );

  const branchHead = (branch: string) =>
    json(HttpClientRequest.get(url(`${repo}/git/ref/heads/${branch}`)), Ref).pipe(Effect.map((ref) => ref.object.sha));

  const commitToBranch = Effect.fn("GitHub.commitToBranch")(function* (input: {
    readonly branch: string;
    readonly base: string;
    readonly message: string;
    readonly changes: ReadonlyArray<FileChange>;
  }) {
    const base = yield* json(HttpClientRequest.get(url(`${repo}/git/commits/${input.base}`)), GitCommit);
    const tree = yield* json(
      HttpClientRequest.post(url(`${repo}/git/trees`)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          base_tree: base.tree.sha,
          tree: input.changes.map((change) =>
            change.content === null
              ? { path: change.path, mode: "100644", type: "blob", sha: null }
              : { path: change.path, mode: "100644", type: "blob", content: change.content },
          ),
        }),
      ),
      Sha,
    );
    const commit = yield* json(
      HttpClientRequest.post(url(`${repo}/git/commits`)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          message: input.message,
          tree: tree.sha,
          parents: [base.sha],
        }),
      ),
      Sha,
    );
    yield* send(
      HttpClientRequest.patch(url(`${repo}/git/refs/heads/${input.branch}`)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          sha: commit.sha,
          force: true,
        }),
      ),
    ).pipe(
      Effect.catchIf(
        (error) => error.status === 422 || error.status === 404,
        () =>
          send(
            HttpClientRequest.post(url(`${repo}/git/refs`)).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                ref: `refs/heads/${input.branch}`,
                sha: commit.sha,
              }),
            ),
          ),
      ),
    );
    return commit.sha;
  });

  const deleteBranch = (branch: string) => remove(HttpClientRequest.delete(url(`${repo}/git/refs/heads/${branch}`)));

  // A user's packages and an organization's live under different paths.
  const packagePath = yield* Effect.cached(
    json(HttpClientRequest.get(url(`users/${repository.owner}`)), Owner).pipe(
      Effect.map((owner) => {
        const scope = owner.type === "Organization" ? "orgs" : "users";
        return `${scope}/${repository.owner}/packages/container/${Repository.imagePackage}`;
      }),
    ),
  );

  const packageVersions = packagePath.pipe(
    Effect.flatMap((path) => getAll(`${path}/versions?per_page=100`, Schema.Array(Retention.PackageVersion))),
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.fail(new PackageNotFound({ package: Repository.imageName(repository) })),
    ),
  );

  const deletePackageVersion = (id: number) =>
    packagePath.pipe(
      Effect.flatMap((path) => send(HttpClientRequest.delete(url(`${path}/versions/${id}`)))),
      Effect.asVoid,
    );

  return GitHub.of({
    repository,
    releases,
    createDraftRelease,
    updateRelease,
    publishRelease,
    uploadAsset,
    deleteAsset,
    deleteRelease,
    deleteTag,
    pullRequest,
    openPullRequests,
    openPullRequestFrom,
    createPullRequest,
    updatePullRequest,
    pullRequestOfCommit,
    commitAdding,
    branchHead,
    commitToBranch,
    deleteBranch,
    packageVersions,
    deletePackageVersion,
  });
});

export const GitHubLive = Layer.effect(GitHub, makeGitHub());
