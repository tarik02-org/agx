import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as GitHub from "./GitHub.ts";
import * as Registry from "./Registry.ts";
import * as Retention from "./Retention.ts";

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

/** Whether `remove` went through (or would have); a failure is reported here and counted by the caller. */
const attempt = <E extends { readonly message: string }>(
  options: Options,
  remove: Effect.Effect<void, E>,
): Effect.Effect<boolean> =>
  options.dryRun
    ? Effect.succeed(true)
    : remove.pipe(
        Effect.as(true),
        Effect.catch((error) => Console.error(`  ${error.message}`).pipe(Effect.as(false))),
      );

/**
 * Deletes the releases `select` picks from all of them, each with its tag. A failed deletion is reported and the rest
 * go on; the count of failures is returned.
 */
export const releases = Effect.fn("Cleanup.releases")(function* <E, R>(
  select: (releases: ReadonlyArray<GitHub.Release>) => Effect.Effect<ReadonlyArray<GitHub.Release>, E, R>,
  options: Options,
) {
  const github = yield* GitHub.GitHub;
  const selected = yield* select(yield* github.releases);
  const verb = options.dryRun ? "would delete" : "deleting";
  let failed = 0;
  for (const release of selected) {
    yield* Console.log(`${verb} release ${release.tag_name}`);
    const removed =
      (yield* attempt(options, github.deleteRelease(release.id))) &&
      (yield* attempt(options, github.deleteTag(release.tag_name)));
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
  const github = yield* GitHub.GitHub;
  const registry = yield* Registry.Registry;
  const found = yield* github.packageVersions.pipe(
    Effect.asSome,
    Effect.catchTag("PackageNotFound", (missing) => Console.log(missing.message).pipe(Effect.as(Option.none()))),
  );
  if (Option.isNone(found)) {
    return 0;
  }
  const versions = found.value;
  const selected = yield* select(versions);
  if (selected.length === 0) {
    yield* Console.log("no image to delete");
    return 0;
  }
  const verb = options.dryRun ? "would delete" : "deleting";
  let failed = 0;
  for (const version of selected) {
    // Read before the index goes. Without them the index still goes, its children left behind.
    const children = yield* registry
      .childDigests(version.name)
      .pipe(
        Effect.catchTag("RegistryError", (error) =>
          Console.error(`  ${error.message}; its manifests stay`).pipe(Effect.as([])),
        ),
      );
    yield* Console.log(`${verb} image ${version.name} (${version.metadata.container.tags.join(", ")})`);
    if (!(yield* attempt(options, github.deletePackageVersion(version.id)))) {
      failed += 1;
      continue;
    }
    for (const child of Retention.childrenOf(versions, children)) {
      yield* Console.log(`  ${verb} ${child.name}`);
      if (!(yield* attempt(options, github.deletePackageVersion(child.id)))) {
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
  const github = yield* GitHub.GitHub;
  const open = yield* github.openPullRequests;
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
