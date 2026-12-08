import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Git from "./Git.ts";
import * as GitHub from "./GitHub.ts";
import * as Repository from "./Repository.ts";
import * as Version from "./Version.ts";

/** What to publish could not be decided: an unreadable version, or a pull request that may not be previewed. */
export class PlanError extends Schema.TaggedError<PlanError>()("PlanError", {
  description: Schema.String,
}) {
  override get message(): string {
    return this.description;
  }
}

const PackageJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/** The project's version: the root `package.json`'s, which the version pull request raises. */
export const projectVersion = Effect.fn("Plan.projectVersion")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs
    .readFileString(path.join(directory, "package.json"))
    .pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new PlanError({ description: error.message }))));
  const { version } = yield* Schema.decodeEffect(PackageJson)(text).pipe(
    Effect.catchTag("SchemaError", (error) =>
      Effect.fail(new PlanError({ description: `package.json: ${error.message}` })),
    ),
  );
  return yield* Effect.fromOption(
    Version.parse(version),
    () => new PlanError({ description: `package.json's version ${version} is not x.y.z` }),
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
  const github = yield* GitHub.GitHub;
  const pull = yield* github.pullRequest(pullRequest);
  if (pull.state !== "open") {
    return yield* new PlanError({ description: `#${pullRequest} is ${pull.state}` });
  }
  if (pull.head.repo?.full_name !== Repository.fullName(github.repository)) {
    return yield* new PlanError({ description: `#${pullRequest} comes from a fork` });
  }
  const sha = yield* Git.resolve(directory, "HEAD");
  if (sha !== pull.head.sha) {
    return yield* new PlanError({
      description: `#${pullRequest} moved to ${pull.head.sha} since ${sha} was checked out; its next run previews it`,
    });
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
