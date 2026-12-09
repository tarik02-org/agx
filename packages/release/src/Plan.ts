import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Git from "./Git.ts";
import * as GitHubPulls from "./GitHubPulls.ts";
import * as Repository from "./Repository.ts";
import * as Version from "./Version.ts";
import { CurrentRepository } from "./CurrentRepository.ts";

export const Unreadable = Schema.TaggedStruct("Unreadable", {});
export const Undecodable = Schema.TaggedStruct("Undecodable", {});
export const NoVersion = Schema.TaggedStruct("NoVersion", {});
export const NotSemver = Schema.TaggedStruct("NotSemver", { version: Schema.String });

/** The project's version could not be read from its `package.json`. */
export class ProjectVersionError extends Schema.TaggedError<ProjectVersionError>()("ProjectVersionError", {
  path: Schema.String,
  reason: Schema.Union([Unreadable, Undecodable, NoVersion, NotSemver]),
  cause: Schema.optionalKey(
    Schema.Union([Schema.instanceOf(PlatformError.PlatformError), Schema.instanceOf(Schema.SchemaError)]),
  ),
}) {
  override get message(): string {
    return Match.valueTags(this.reason, {
      Unreadable: () => `${this.path} cannot be read`,
      Undecodable: () => `${this.path} is not JSON with a string version`,
      NoVersion: () => `${this.path} has no top-level version`,
      NotSemver: (reason) => `${this.path}'s version ${reason.version} is not x.y.z`,
    });
  }
}

export const NotOpen = Schema.TaggedStruct("NotOpen", { state: Schema.String });
export const FromFork = Schema.TaggedStruct("FromFork", {});
export const Moved = Schema.TaggedStruct("Moved", { head: Schema.String, checkout: Schema.String });

/** A pull request that may not be previewed. */
export class PreviewRefused extends Schema.TaggedError<PreviewRefused>()("PreviewRefused", {
  pullRequest: Schema.Int,
  reason: Schema.Union([NotOpen, FromFork, Moved]),
}) {
  override get message(): string {
    return Match.valueTags(this.reason, {
      NotOpen: (reason) => `#${this.pullRequest} is ${reason.state}`,
      FromFork: () => `#${this.pullRequest} comes from a fork`,
      Moved: (reason) =>
        `#${this.pullRequest} moved to ${reason.head} since ${reason.checkout} was checked out; its next run previews it`,
    });
  }
}

const PackageJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const decodePackageJson = Schema.decodeEffect(PackageJson);

/** The project's version: the root `package.json`'s, which the version pull request raises. */
export const projectVersion = Effect.fn("Plan.projectVersion")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, "package.json");
  const text = yield* fs
    .readFileString(file)
    .pipe(
      Effect.catchTag("PlatformError", (cause) =>
        Effect.fail(new ProjectVersionError({ path: file, reason: Unreadable.make({}), cause })),
      ),
    );
  const { version } = yield* decodePackageJson(text).pipe(
    Effect.catchTag("SchemaError", (cause) =>
      Effect.fail(new ProjectVersionError({ path: file, reason: Undecodable.make({}), cause })),
    ),
  );
  return yield* Effect.fromOption(
    Version.parse(version),
    () => new ProjectVersionError({ path: file, reason: NotSemver.make({ version }) }),
  );
});

/**
 * What a commit of the default branch publishes, from the checkout of it: a release when its version has no tag yet
 * and is newer than the last release (the version pull request was merged), a nightly otherwise.
 */
export const branch = Effect.fn("Plan.branch")(function* (directory: string, ref: string) {
  const version = yield* projectVersion(directory);
  const sha = yield* Git.resolve(directory, ref);
  const last = yield* Git.lastRelease(directory, ref);
  const released = yield* Git.hasTag(directory, `v${Version.format(version)}`);
  const base = Option.match(last, { onNone: () => Version.zero, onSome: (each) => each.version });
  const newer = Version.compare(version, base) > 0;
  if (!released && newer) {
    return Version.release(version, sha);
  }
  return Version.nightly({
    base,
    commits: yield* Git.commitsSince(
      directory,
      ref,
      Option.map(last, (each) => each.tag),
    ),
    sha,
    shortSha: yield* Git.shortSha(directory, ref),
  });
});

/**
 * What a pull request's preview publishes, from the checkout of its head: refused unless it is open, from a branch of
 * this repository (a fork's code is never published with this repository's token), and the checkout is its head.
 */
export const preview = Effect.fn("Plan.preview")(function* (directory: string, pullRequest: number, run: number) {
  const repository = yield* CurrentRepository;
  const pull = yield* GitHubPulls.get(repository, pullRequest);
  if (pull.state !== "open") {
    return yield* new PreviewRefused({ pullRequest, reason: NotOpen.make({ state: pull.state }) });
  }
  if (pull.head.repo?.full_name !== Repository.fullName(repository)) {
    return yield* new PreviewRefused({ pullRequest, reason: FromFork.make({}) });
  }
  const sha = yield* Git.resolve(directory, "HEAD");
  if (sha !== pull.head.sha) {
    return yield* new PreviewRefused({ pullRequest, reason: Moved.make({ head: pull.head.sha, checkout: sha }) });
  }
  const last = yield* Git.lastRelease(directory, "HEAD");
  return Version.preview({
    base: Option.match(last, { onNone: () => Version.zero, onSome: (each) => each.version }),
    pullRequest,
    run,
    sha,
    shortSha: yield* Git.shortSha(directory, "HEAD"),
  });
});
