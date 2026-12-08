import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as GitHub from "./GitHub.ts";
import * as ImageVersions from "./ImageVersions.ts";
import * as Registry from "./Registry.ts";

/** Some deletions failed; each was reported as it happened, and the rest went on. */
export class DeletionsFailed extends Schema.TaggedError<DeletionsFailed>()("DeletionsFailed", {
  failed: Schema.Int,
}) {
  override get message(): string {
    return `${this.failed} deletion(s) failed`;
  }
}

export interface Options {
  /** List what would be deleted, children included, without deleting anything. */
  readonly dryRun: boolean;
}

/**
 * Deletes the versions `select` picks from all of the image's, each with the untagged versions of the manifests its
 * index lists, which ghcr.io lists as versions of their own. A failed deletion is reported and the rest go on; the
 * run fails at the end if any did. An image not pushed yet has nothing to delete.
 */
export const run = Effect.fn("VersionDeletion.run")(function* <E, R>(
  select: (versions: ReadonlyArray<GitHub.PackageVersion>) => Effect.Effect<ReadonlyArray<GitHub.PackageVersion>, E, R>,
  options: Options,
) {
  const github = yield* GitHub.GitHub;
  const registry = yield* Registry.Registry;
  const found = yield* github.packageVersions.pipe(
    Effect.asSome,
    Effect.catchTag("PackageNotFound", (missing) => Console.log(missing.message).pipe(Effect.as(Option.none()))),
  );
  if (Option.isNone(found)) {
    return;
  }
  const versions = found.value;
  const selected = yield* select(versions);
  if (selected.length === 0) {
    yield* Console.log("nothing to delete");
    return;
  }
  const verb = options.dryRun ? "would delete" : "deleting";
  /** Whether the version is gone (or would be); a failure is reported here. */
  const remove = (version: GitHub.PackageVersion) =>
    options.dryRun
      ? Effect.succeed(true)
      : github.deletePackageVersion(version.id).pipe(
          Effect.as(true),
          Effect.catchTag("GitHubError", (error) => Console.error(`  ${error.message}`).pipe(Effect.as(false))),
        );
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
    yield* Console.log(`${verb} ${version.name} (${version.metadata.container.tags.join(", ")})`);
    if (!(yield* remove(version))) {
      failed += 1;
      continue;
    }
    for (const child of ImageVersions.childrenOf(versions, children)) {
      yield* Console.log(`  ${verb} ${child.name}`);
      if (!(yield* remove(child))) {
        failed += 1;
      }
    }
  }
  if (failed > 0) {
    return yield* new DeletionsFailed({ failed });
  }
});
