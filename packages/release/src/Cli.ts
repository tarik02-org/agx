import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Build from "./Build.ts";
import * as Changesets from "./Changesets.ts";
import * as Cleanup from "./Cleanup.ts";
import * as GitHub from "./GitHub.ts";
import * as Plan from "./Plan.ts";
import * as Process from "./Process.ts";
import * as Publish from "./Publish.ts";
import * as Registry from "./Registry.ts";
import * as Retention from "./Retention.ts";
import * as Version from "./Version.ts";
import * as VersionPr from "./VersionPr.ts";

/** Builds the services a subcommand needs when it runs, so `--help` needs no token. */
const layerGitHub = Layer.mergeAll(GitHub.layer, Registry.layer);

const dryRun = Flag.Boolean("dry-run").pipe(
  Flag.withDescription("Show what would change, and change nothing"),
  Flag.withDefault(false),
);

const pullRequest = Flag.Int("pr").pipe(Flag.withDescription("The pull request's number"));

const planFlag = Flag.String("plan").pipe(
  Flag.withDescription("The plan `release plan` printed, as JSON"),
  Flag.withSchema(Version.PlanJson),
);

/**
 * Writes the plan where the next jobs read it: as the step's outputs `plan` (JSON) and `kind` when Actions gives a
 * `GITHUB_OUTPUT` file, and on standard output.
 */
const emit = Effect.fn("Cli.emit")(function* (plan: Version.Plan) {
  const json = yield* Schema.encodeEffect(Version.PlanJson)(plan);
  yield* Console.log(json);
  const output = yield* Config.option(Config.String("GITHUB_OUTPUT"));
  if (Option.isSome(output)) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(output.value, `plan=${json}\nkind=${plan.kind}\ntag=${plan.tag}\n`, { flag: "a" });
  }
});

const planBranch = Command.make(
  "branch",
  {
    ref: Flag.String("ref").pipe(Flag.withDescription("The commit of the default branch"), Flag.withDefault("HEAD")),
  },
  ({ ref }) => Plan.branch(".", ref).pipe(Effect.flatMap(emit)),
).pipe(
  Command.withDescription(
    "Plan a commit of the default branch, from its checkout: a release when its version is untagged, a nightly otherwise",
  ),
);

const planPreview = Command.make(
  "preview",
  {
    pullRequest,
    run: Flag.Int("run").pipe(Flag.withDescription("The workflow run's number")),
  },
  ({ pullRequest, run }) => Plan.preview(".", pullRequest, run).pipe(Effect.flatMap(emit)),
).pipe(Command.withDescription("Plan a preview of a pull request, from the checkout of its head"));

const plan = Command.make("plan").pipe(
  Command.withDescription("Decide what to publish: version, tag, archive names and image tags"),
  Command.withSubcommands([planBranch, planPreview.pipe(Command.provide(layerGitHub))]),
);

const buildBinaries = Command.make("binaries", { plan: planFlag }, ({ plan }) => Build.binaries(plan)).pipe(
  Command.withDescription("Build agx's archives and checksums into dist/ with GoReleaser"),
);

const buildImage = Command.make(
  "image",
  {
    plan: planFlag,
    output: Flag.String("output").pipe(Flag.withDescription("The OCI archive to write")),
    cache: Flag.Boolean("cache").pipe(
      Flag.withDescription("Use GitHub Actions' cache for the build's layers"),
      Flag.withDefault(false),
    ),
  },
  ({ plan, output, cache }) => Build.image(plan, { output, cache }),
).pipe(Command.withDescription("Build the hub's image for linux/amd64 and linux/arm64 into an OCI archive"));

const build = Command.make("build").pipe(
  Command.withDescription("Build what a plan publishes, without publishing it"),
  Command.withSubcommands([buildBinaries, buildImage]),
);

const publish = Command.make(
  "publish",
  {
    plan: planFlag,
    image: Flag.String("image").pipe(Flag.withDescription("The OCI archive `build image` wrote")),
  },
  ({ plan, image }) => Publish.publish(plan, image),
).pipe(
  Command.withDescription(
    "Push the image, make the GitHub release with dist/'s archives, then prune nightlies or the pull request's older previews",
  ),
);

const cleanupPreviews = Command.make("previews", { pullRequest, dryRun }, ({ pullRequest, dryRun }) =>
  Cleanup.previewsOf(pullRequest, {}, { dryRun }).pipe(Effect.flatMap(Cleanup.failOnErrors)),
).pipe(Command.withDescription("Delete a pull request's previews: releases, tags and images"));

const cleanupClosedPreviews = Command.make("closed-previews", { dryRun }, ({ dryRun }) =>
  Cleanup.closedPreviews({ dryRun }).pipe(Effect.flatMap(Cleanup.failOnErrors)),
).pipe(Command.withDescription("Delete the previews of pull requests that are no longer open"));

const cleanupNightlies = Command.make(
  "nightlies",
  {
    keep: Flag.Int("keep").pipe(
      Flag.withDescription("How many of the newest nightlies to keep"),
      Flag.withDefault(Retention.nightliesKept),
    ),
    dryRun,
  },
  ({ keep, dryRun }) => Cleanup.nightlies(keep, { dryRun }).pipe(Effect.flatMap(Cleanup.failOnErrors)),
).pipe(Command.withDescription("Delete all but the newest nightlies: releases, tags and images"));

const cleanup = Command.make("cleanup").pipe(
  Command.withDescription("Delete previews and old nightlies"),
  Command.withSubcommands([cleanupPreviews, cleanupClosedPreviews, cleanupNightlies]),
);

const versionPr = Command.make("version-pr", { dryRun }, ({ dryRun }) => VersionPr.sync({ dryRun })).pipe(
  Command.withDescription("Open, update or close the version pull request from the pending changesets"),
);

const changeset = Command.make(
  "changeset",
  {
    bump: Flag.Literals("bump", Version.Bump.literals).pipe(
      Flag.withDescription("patch for a fix, minor for a feature, major for a breaking change"),
    ),
    summary: Flag.String("summary").pipe(Flag.withDescription("What changed, for the changelog: one sentence or more")),
  },
  ({ bump, summary }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(Changesets.directory, { recursive: true });
      const taken = yield* fs.readDirectory(Changesets.directory);
      const file = `${Changesets.directory}/${Changesets.fileName(summary, taken)}`;
      yield* fs.writeFileString(file, Changesets.render(bump, summary));
      yield* Console.log(`wrote ${file}`);
    }),
).pipe(Command.withDescription("Write a changeset for this change: how much it raises the version, and its summary"));

/** agx's release tool: the steps of the release workflows, and changesets. */
export const command = Command.make("release").pipe(
  Command.withDescription("Plan, build and publish agx's releases, nightlies and previews"),
  Command.withSubcommands([
    plan,
    build,
    publish.pipe(Command.provide(layerGitHub)),
    cleanup.pipe(Command.provide(layerGitHub)),
    versionPr.pipe(Command.provide(layerGitHub)),
    changeset,
  ]),
  Command.provide(Process.layer),
);
