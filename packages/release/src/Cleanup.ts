import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as Diagnostics from "./Diagnostics.ts";
import * as GitHubGit from "./GitHubGit.ts";
import * as GitHubPackages from "./GitHubPackages.ts";
import * as GitHubPulls from "./GitHubPulls.ts";
import * as GitHubReleases from "./GitHubReleases.ts";
import * as ImagePackage from "./ImagePackage.ts";
import * as Registry from "./Registry.ts";
import * as Repository from "./Repository.ts";
import type * as Responses from "./Responses.ts";
import * as Retention from "./Retention.ts";
import { CurrentRepository } from "./CurrentRepository.ts";

/** Some deletions failed; each was reported as it happened, and the rest went on. */
export class DeletionsFailed extends Schema.TaggedError<DeletionsFailed>()("DeletionsFailed", {
  failed: Schema.Int,
}) {
  override get message(): string {
    return `${this.failed} deletion(s) failed`;
  }
}

export interface Options {
  /** List what would be deleted, without deleting anything. */
  readonly dryRun: boolean;
}

/** A failure reported on standard error, indented under what it is about, with its details. */
const report = (error: { readonly message: string }, suffix = "") =>
  Console.error([`  ${error.message}${suffix}`, ...Diagnostics.of(error)].join("\n"));

/** Whether `remove` went through (or would have); a failure is reported here and counted by the caller. */
const attempt = <R>(
  options: Options,
  remove: Effect.Effect<void, Responses.UnexpectedStatus | HttpClientError.HttpClientError, R>,
): Effect.Effect<boolean, never, R> =>
  options.dryRun
    ? Effect.succeed(true)
    : remove.pipe(
        Effect.as(true),
        Effect.catchTags({
          UnexpectedStatus: (error) => report(error).pipe(Effect.as(false)),
          HttpClientError: (error) => report(error).pipe(Effect.as(false)),
        }),
      );

/**
 * Deletes the releases `select` picks from all of them, each with its tag. A failed deletion is reported and the rest
 * go on; the count of failures is returned.
 */
export const releases = Effect.fn("Cleanup.releases")(function* <E, R>(
  select: (
    releases: ReadonlyArray<GitHubReleases.Release>,
  ) => Effect.Effect<ReadonlyArray<GitHubReleases.Release>, E, R>,
  options: Options,
) {
  const repository = yield* CurrentRepository;
  const selected = yield* select(yield* GitHubReleases.list(repository));
  const verb = options.dryRun ? "would delete" : "deleting";
  let failed = 0;
  for (const release of selected) {
    yield* Console.log(`${verb} release ${release.tag_name}`);
    // A release or tag already gone (404) is what the deletion was for.
    const removed =
      (yield* attempt(
        options,
        GitHubReleases.remove(repository, release.id).pipe(Effect.catchTag("NotFound", () => Effect.void)),
      )) &&
      (yield* attempt(
        options,
        GitHubGit.deleteRef(repository, `tags/${release.tag_name}`).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
        ),
      ));
    if (!removed) {
      failed += 1;
    }
  }
  if (selected.length === 0) {
    yield* Console.log("no release to delete");
  }
  return failed;
});

/**
 * The digests of the manifests an image version's index lists, read before the index goes. Unreadable, they are
 * reported and none are given: the index still goes, its children left behind.
 */
const childDigestsOf = (
  image: string,
  token: ReturnType<typeof Registry.pullToken>,
  version: Retention.PackageVersion,
) =>
  token.pipe(
    Effect.flatMap((pullToken) => Registry.childDigests(image, version.name, pullToken)),
    Effect.catchTags({
      HttpClientError: (error) => report(error, "; its manifests stay").pipe(Effect.as([])),
      SchemaError: (error) => report(error, "; its manifests stay").pipe(Effect.as([])),
      UnexpectedStatus: (error) => report(error, "; its manifests stay").pipe(Effect.as([])),
    }),
  );

/**
 * Deletes the image versions `select` picks from all of the image's, each with the untagged versions of the manifests
 * its index lists, which ghcr.io lists as versions of their own. A failed deletion is reported and the rest go on; the
 * count of failures is returned. An image not pushed yet has nothing to delete.
 */
export const images = Effect.fn("Cleanup.images")(function* <E, R>(
  select: (
    versions: ReadonlyArray<Retention.PackageVersion>,
  ) => Effect.Effect<ReadonlyArray<Retention.PackageVersion>, E, R>,
  options: Options,
) {
  const repository = yield* CurrentRepository;
  const found = yield* ImagePackage.versions(repository).pipe(
    Effect.asSome,
    Effect.catchTag("PackageNotFound", (missing) => Console.log(missing.message).pipe(Effect.as(Option.none()))),
  );
  if (Option.isNone(found)) {
    return 0;
  }
  const { pkg, versions } = found.value;
  const selected = yield* select(versions);
  if (selected.length === 0) {
    yield* Console.log("no image to delete");
    return 0;
  }
  const image = Repository.imagePath(repository);
  const token = yield* Effect.cached(Registry.pullToken(Repository.registry, image));
  const verb = options.dryRun ? "would delete" : "deleting";
  let failed = 0;
  for (const version of selected) {
    const children = yield* childDigestsOf(image, token, version);
    yield* Console.log(`${verb} image ${version.name} (${version.metadata.container.tags.join(", ")})`);
    if (!(yield* attempt(options, GitHubPackages.deleteVersion(pkg, version.id)))) {
      failed += 1;
      continue;
    }
    for (const child of Retention.childrenOf(versions, children)) {
      yield* Console.log(`  ${verb} ${child.name}`);
      if (!(yield* attempt(options, GitHubPackages.deleteVersion(pkg, child.id)))) {
        failed += 1;
      }
    }
  }
  return failed;
});

/** Fails if any deletion did. */
export const failOnErrors = (failed: number) =>
  failed > 0 ? Effect.fail(new DeletionsFailed({ failed })) : Effect.void;

/** A pull request's previews but the one just published (`keepTag`, `keepDigest`): releases, tags and images. */
export const previewsOf = Effect.fn("Cleanup.previewsOf")(function* (
  pullRequest: number,
  keep: { readonly tag?: string | undefined; readonly digest?: string | undefined },
  options: Options,
) {
  const failedReleases = yield* releases(
    (all) => Effect.succeed(Retention.previewReleases(all, pullRequest, keep.tag)),
    options,
  );
  const failedImages = yield* images(
    (all) => Effect.succeed(Retention.previewImages(all, pullRequest, keep.digest)),
    options,
  );
  return failedReleases + failedImages;
});

/** The previews of every pull request that is no longer open. */
export const closedPreviews = Effect.fn("Cleanup.closedPreviews")(function* (options: Options) {
  const open = yield* GitHubPulls.listOpen(yield* CurrentRepository);
  const failedReleases = yield* releases((all) => Effect.succeed(Retention.closedPreviewReleases(all, open)), options);
  const failedImages = yield* images((all) => Effect.succeed(Retention.closedPreviewImages(all, open)), options);
  return failedReleases + failedImages;
});

/** All but the `keep` newest nightlies: releases, tags and images. */
export const nightlies = Effect.fn("Cleanup.nightlies")(function* (keep: number, options: Options) {
  const failedReleases = yield* releases((all) => Effect.succeed(Retention.staleNightlyReleases(all, keep)), options);
  const failedImages = yield* images((all) => Effect.succeed(Retention.staleNightlyImages(all, keep)), options);
  return failedReleases + failedImages;
});
