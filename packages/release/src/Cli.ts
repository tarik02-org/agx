import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GitHub from "./GitHub.ts";
import * as ImageVersions from "./ImageVersions.ts";
import * as Registry from "./Registry.ts";
import * as VersionDeletion from "./VersionDeletion.ts";

const dryRun = Flag.Boolean("dry-run").pipe(
  Flag.withDescription("List what would be deleted, the manifests of each index included, and delete nothing"),
  Flag.withDefault(false),
);

const pullRequest = Flag.Int("pr").pipe(Flag.withDescription("The pull request's number"));

const deletePreviews = Command.make(
  "delete-previews",
  {
    pullRequest,
    keep: Flag.String("keep").pipe(
      Flag.withDescription("The digest of a preview to keep: the one just pushed"),
      Flag.optional,
    ),
    dryRun,
  },
  ({ pullRequest, keep, dryRun }) =>
    VersionDeletion.run(
      (versions) => Effect.succeed(ImageVersions.previews(versions, pullRequest, Option.getOrUndefined(keep))),
      { dryRun },
    ),
).pipe(Command.withDescription("Delete a pull request's preview images (:pr-<number>, :pr-<number>-<commit>)"));

const deleteClosedPreviews = Command.make("delete-closed-previews", { dryRun }, ({ dryRun }) =>
  VersionDeletion.run(
    (versions) =>
      GitHub.GitHub.use((github) => github.openPullRequests).pipe(
        Effect.map((open) => ImageVersions.closedPreviews(versions, open)),
      ),
    { dryRun },
  ),
).pipe(Command.withDescription("Delete the preview images of pull requests that are no longer open"));

const pruneNightlies = Command.make(
  "prune-nightlies",
  {
    keep: Flag.Int("keep").pipe(Flag.withDescription("How many of the newest nightlies to keep"), Flag.withDefault(10)),
    dryRun,
  },
  ({ keep, dryRun }) =>
    VersionDeletion.run((versions) => Effect.succeed(ImageVersions.staleNightlies(versions, keep)), { dryRun }),
).pipe(Command.withDescription("Delete the nightly images (:nightly, :nightly-…) but the newest"));

/**
 * Deletes versions of the repository's image on ghcr.io (`GITHUB_REPOSITORY`), with `GH_TOKEN`: it needs
 * `packages: write` and the Admin role on the package to delete, `read:packages` for `--dry-run`.
 */
export const command = Command.make("images").pipe(
  Command.withDescription("Delete versions of this repository's container image on ghcr.io"),
  Command.withSubcommands([deletePreviews, deleteClosedPreviews, pruneNightlies]),
  // Built when a subcommand runs, so `--help` needs no token.
  Command.provide(Layer.mergeAll(GitHub.layer, Registry.layer)),
);
