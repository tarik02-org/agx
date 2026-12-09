import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as GitHubApi from "./GitHubApi.ts";
import type * as Repository from "./Repository.ts";
import * as Responses from "./Responses.ts";
import * as Retention from "./Retention.ts";
import * as UrlPath from "./UrlPath.ts";
import { GitHubClient } from "./GitHubClient.ts";
import { GitHubUploads } from "./GitHubUploads.ts";

/** A repository's releases and their assets. */

export const ReleaseAsset = Schema.Struct({ id: Schema.Int, name: Schema.String });

/** A GitHub release, drafts included. */
export const Release = Schema.Struct({
  ...Retention.Release.fields,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  upload_url: Schema.String,
  html_url: Schema.String,
  assets: Schema.Array(ReleaseAsset),
});
export type Release = typeof Release.Type;

const decodeRelease = GitHubApi.json(Release);
const decodeReleases = GitHubApi.json(Schema.Array(Release));

export interface ReleaseInput {
  readonly tag: string;
  readonly target: string;
  readonly title: string;
  readonly notes: string;
  readonly prerelease: boolean;
}

const releaseBody = (input: ReleaseInput) => ({
  tag_name: input.tag,
  target_commitish: input.target,
  name: input.title,
  body: input.notes,
  prerelease: input.prerelease,
});

const notFoundOr = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.matchStatus(response, {
    "2xx": () => Effect.void,
    404: Responses.notFound,
    orElse: Responses.unexpected,
  });

/** Every release, drafts included, all pages. */
export const list = Effect.fn("GitHubReleases.list")(function* (repository: Repository.Repository) {
  return yield* GitHubApi.all(
    UrlPath.make`${GitHubApi.repositoryPath(repository)}/releases`,
    { per_page: "100" },
    decodeReleases,
  );
});

/** A new draft release; publishing it (`publish`) makes its tag at `target`. */
export const createDraft = Effect.fn("GitHubReleases.createDraft")(function* (
  repository: Repository.Repository,
  input: ReleaseInput,
) {
  const http = yield* GitHubClient;
  return yield* HttpClientRequest.post(UrlPath.make`${GitHubApi.repositoryPath(repository)}/releases`).pipe(
    HttpClientRequest.bodyJsonUnsafe({ ...releaseBody(input), draft: true }),
    http.execute,
    Effect.flatMap(decodeRelease),
  );
});

export const update = Effect.fn("GitHubReleases.update")(function* (
  repository: Repository.Repository,
  id: number,
  input: ReleaseInput,
) {
  const http = yield* GitHubClient;
  return yield* HttpClientRequest.patch(UrlPath.make`${GitHubApi.repositoryPath(repository)}/releases/${id}`).pipe(
    HttpClientRequest.bodyJsonUnsafe(releaseBody(input)),
    http.execute,
    Effect.flatMap(decodeRelease),
  );
});

/** Publishes a draft; `latest` makes it the repository's latest release. */
export const publish = Effect.fn("GitHubReleases.publish")(function* (
  repository: Repository.Repository,
  id: number,
  latest: boolean,
) {
  const http = yield* GitHubClient;
  return yield* HttpClientRequest.patch(UrlPath.make`${GitHubApi.repositoryPath(repository)}/releases/${id}`).pipe(
    HttpClientRequest.bodyJsonUnsafe({ draft: false, make_latest: latest ? "true" : "false" }),
    http.execute,
    Effect.flatMap(decodeRelease),
  );
});

/** Deletes a release; its tag stays. */
export const remove = Effect.fn("GitHubReleases.remove")(function* (repository: Repository.Repository, id: number) {
  const http = yield* GitHubClient;
  return yield* http
    .del(UrlPath.make`${GitHubApi.repositoryPath(repository)}/releases/${id}`)
    .pipe(Effect.flatMap(notFoundOr));
});

export const deleteAsset = Effect.fn("GitHubReleases.deleteAsset")(function* (
  repository: Repository.Repository,
  id: number,
) {
  const http = yield* GitHubClient;
  return yield* http
    .del(UrlPath.make`${GitHubApi.repositoryPath(repository)}/releases/assets/${id}`)
    .pipe(Effect.flatMap(notFoundOr));
});

/** Uploads an asset to the release, on the uploads host its `upload_url` names. */
export const uploadAsset = Effect.fn("GitHubReleases.uploadAsset")(function* (
  release: Release,
  name: string,
  content: Uint8Array,
) {
  const http = yield* GitHubUploads;
  // `upload_url` is a URI template: `…/assets{?name,label}`.
  const url = release.upload_url.replace(/\{.*\}$/, "");
  return yield* HttpClientRequest.post(url).pipe(
    HttpClientRequest.setUrlParam("name", name),
    HttpClientRequest.bodyUint8Array(content, "application/octet-stream"),
    http.execute,
    Effect.flatMap(GitHubApi.ok),
  );
});
