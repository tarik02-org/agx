import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as Repository from "./Repository.ts";
import * as Retention from "./Retention.ts";

/** A GitHub REST API request failed: unreachable, a status other than 2xx, or a body that does not decode. */
export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  request: Schema.String,
  status: Schema.optionalKey(Schema.Finite),
  /** What GitHub answered a status other than 2xx with. */
  body: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(
    Schema.Union([Schema.instanceOf(HttpClientError.HttpClientError), Schema.instanceOf(Schema.SchemaError)]),
  ),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `GitHub ${this.request} failed${status}`;
  }
}

/** The hub's image has no package yet: nothing was pushed. */
export class PackageNotFound extends Schema.TaggedError<PackageNotFound>()("PackageNotFound", {
  package: Schema.String,
}) {
  override get message(): string {
    return `${this.package} has not been pushed yet`;
  }
}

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

export interface ReleaseInput {
  readonly tag: string;
  readonly target: string;
  readonly title: string;
  readonly notes: string;
  readonly prerelease: boolean;
}

/** A file of a commit made through the API: its new contents, or `null` to delete it. */
export interface FileChange {
  readonly path: string;
  readonly content: string | null;
}

/** The repository, its releases, pull requests and the hub's container package, through GitHub's REST API. */
export class GitHub extends Context.Service<
  GitHub,
  {
    readonly repository: Repository.Repository;
    /** Every release, drafts included, all pages. */
    readonly releases: Effect.Effect<ReadonlyArray<Release>, GitHubError>;
    /** A new draft release; publishing it (`publishRelease`) makes its tag at `target`. */
    readonly createDraftRelease: (input: ReleaseInput) => Effect.Effect<Release, GitHubError>;
    readonly updateRelease: (id: number, input: ReleaseInput) => Effect.Effect<Release, GitHubError>;
    /** Publishes a draft; `latest` makes it the repository's latest release. */
    readonly publishRelease: (id: number, latest: boolean) => Effect.Effect<Release, GitHubError>;
    readonly uploadAsset: (release: Release, name: string, content: Uint8Array) => Effect.Effect<void, GitHubError>;
    readonly deleteAsset: (id: number) => Effect.Effect<void, GitHubError>;
    readonly deleteRelease: (id: number) => Effect.Effect<void, GitHubError>;
    /** Deletes a tag; one that is not there is already gone. */
    readonly deleteTag: (tag: string) => Effect.Effect<void, GitHubError>;
    readonly pullRequest: (number: number) => Effect.Effect<PullRequest, GitHubError>;
    /** The numbers of the repository's open pull requests. */
    readonly openPullRequests: Effect.Effect<ReadonlyArray<number>, GitHubError>;
    /** The open pull request from one of this repository's branches, if any. */
    readonly openPullRequestFrom: (branch: string) => Effect.Effect<Option.Option<PullRequest>, GitHubError>;
    readonly createPullRequest: (input: {
      readonly head: string;
      readonly base: string;
      readonly title: string;
      readonly body: string;
    }) => Effect.Effect<PullRequest, GitHubError>;
    readonly updatePullRequest: (
      number: number,
      input: { readonly title?: string; readonly body?: string; readonly state?: "open" | "closed" },
    ) => Effect.Effect<PullRequest, GitHubError>;
    /** The pull request a commit came in with, if any. */
    readonly pullRequestOfCommit: (sha: string) => Effect.Effect<Option.Option<number>, GitHubError>;
    /** The commit that first added a file on `branch`, if any. */
    readonly commitAdding: (path: string, branch: string) => Effect.Effect<Option.Option<string>, GitHubError>;
    /** The commit a branch points at. */
    readonly branchHead: (branch: string) => Effect.Effect<string, GitHubError>;
    /**
     * Commits `changes` on top of `base` and points `branch` at the commit, created or forced: one commit, whatever the
     * branch held before. Made through the API, the commit is the token's (a GitHub App's commits are verified).
     */
    readonly commitToBranch: (input: {
      readonly branch: string;
      readonly base: string;
      readonly message: string;
      readonly changes: ReadonlyArray<FileChange>;
    }) => Effect.Effect<string, GitHubError>;
    readonly deleteBranch: (branch: string) => Effect.Effect<void, GitHubError>;
    /** Every version of the hub's image, all pages. */
    readonly packageVersions: Effect.Effect<ReadonlyArray<Retention.PackageVersion>, GitHubError | PackageNotFound>;
    readonly deletePackageVersion: (id: number) => Effect.Effect<void, GitHubError>;
  }
>()("agx-release/GitHub") {}
