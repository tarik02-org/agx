import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Process from "./Process.ts";
import * as Repository from "./Repository.ts";
import * as Version from "./Version.ts";

/** A build finished without what it should have made. */
export class BuildError extends Schema.TaggedError<BuildError>()("BuildError", {
  /** The release assets GoReleaser did not write into `dist/`. */
  missing: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `GoReleaser made no ${this.missing.join(", ")}`;
  }
}

/** Where GoReleaser leaves the archives and `checksums.txt` (`.goreleaser.yaml`). */
export const distDirectory = "dist";

/** The hub image's Dockerfile, built with the repository's root as its context. */
export const dockerfile = "packages/hub-server/Dockerfile";

export const platforms = ["linux/amd64", "linux/arm64"] as const;

/**
 * GoReleaser's arguments and environment for a plan: always a snapshot, which builds from the checkout without looking
 * at tags; the plan's version goes into the binaries and its archive version into the archives' names.
 */
export const goreleaserCommand = (plan: Version.Plan) => ({
  args: ["release", "--snapshot", "--clean", "--skip=publish"],
  env: { SNAPSHOT_VERSION: plan.version, ARCHIVE_VERSION: plan.archiveVersion },
});

/** Builds the agx binaries' archives into `dist/` and checks every asset the release attaches is there. */
export const binaries = Effect.fn("Build.binaries")(function* (plan: Version.Plan) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const command = goreleaserCommand(plan);
  yield* ChildProcess.make("goreleaser", command.args, {
    env: command.env,
    extendEnv: true,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  }).pipe(Process.exitOk);
  const missing = yield* Effect.filter(Version.assetNames(plan.archiveVersion), (name) =>
    fs.exists(path.join(distDirectory, name)).pipe(
      Effect.map((exists) => !exists),
      Effect.catchTag("PlatformError", () => Effect.succeed(true)),
    ),
  );
  if (missing.length > 0) {
    return yield* new BuildError({ missing });
  }
});

export interface ImageOptions {
  /** The OCI archive the multi-platform image is written to. */
  readonly output: string;
  /** Read and write the build cache through GitHub Actions' cache service. */
  readonly cache: boolean;
}

/**
 * `docker buildx build`'s arguments for the hub's image of a plan, both platforms, into an OCI archive that the publish
 * step pushes. Releases and nightlies carry a build provenance attestation and an SBOM; previews, which are not kept,
 * none.
 */
export const imageCommand = (
  plan: Version.Plan,
  options: ImageOptions & { readonly source: string },
): ReadonlyArray<string> => {
  const attest = plan.kind !== "preview";
  const metadata = [
    ["org.opencontainers.image.source", options.source],
    ["org.opencontainers.image.revision", plan.sha],
    ["org.opencontainers.image.version", plan.version],
  ] as const;
  return [
    "buildx",
    "build",
    "--file",
    dockerfile,
    "--platform",
    platforms.join(","),
    "--build-arg",
    `AGX_HUB_VERSION=${plan.version}`,
    "--label",
    "org.opencontainers.image.title=agx hub",
    "--label",
    "org.opencontainers.image.licenses=MIT",
    ...metadata.flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    // ghcr.io shows a multi-platform image's description from its index.
    "--annotation",
    "index:org.opencontainers.image.description=agx hub: one MCP endpoint for every coding agent",
    ...metadata.flatMap(([key, value]) => ["--annotation", `index:${key}=${value}`]),
    `--provenance=${attest ? "mode=max" : "false"}`,
    `--sbom=${attest ? "true" : "false"}`,
    ...(options.cache ? ["--cache-from", "type=gha,scope=image", "--cache-to", "type=gha,scope=image,mode=max"] : []),
    "--output",
    `type=oci,dest=${options.output}`,
    ".",
  ];
};

/** Builds the hub's image for both platforms into an OCI archive. */
export const image = Effect.fn("Build.image")(function* (plan: Version.Plan, options: ImageOptions) {
  const repository = yield* Repository.config;
  const server = yield* Config.String("GITHUB_SERVER_URL").pipe(Config.withDefault("https://github.com"));
  const args = imageCommand(plan, { ...options, source: `${server}/${Repository.fullName(repository)}` });
  yield* ChildProcess.make("docker", args, { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).pipe(
    Process.exitOk,
  );
});
