import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Build from "./Build.ts";
import * as Cleanup from "./Cleanup.ts";
import * as GitHub from "./GitHub.ts";
import * as Process from "./Process.ts";
import * as ReleaseNotes from "./ReleaseNotes.ts";
import * as Repository from "./Repository.ts";
import * as Retention from "./Retention.ts";
import * as Version from "./Version.ts";

/** Publishing could not go on: an archive or digest missing, a release in a state it cannot take over. */
export class PublishError extends Schema.TaggedError<PublishError>()("PublishError", {
  description: Schema.String,
}) {
  override get message(): string {
    return this.description;
  }
}

/** The branch nightlies are built from; `:nightly` follows its head. */
const branch = Config.String("RELEASE_BRANCH").pipe(Config.withDefault("master"));

const platformFailure = (error: { readonly message: string }) => new PublishError({ description: error.message });

/**
 * Pushes the OCI archive of the hub's image under the plan's tags, with skopeo: the archive once, under its first tag,
 * then the other tags onto that digest. A head tag (`:nightly`) moves only while the plan's commit is still the
 * branch's head, as a nightly of an older commit can finish after a newer one's.
 */
export const pushImage = Effect.fn("Publish.pushImage")(function* (plan: Version.Plan, archive: string) {
  const process = yield* Process.Process;
  const fs = yield* FileSystem.FileSystem;
  const github = yield* GitHub.GitHub;
  const token = yield* Repository.token;
  const actor = yield* Config.String("GITHUB_ACTOR").pipe(Config.withDefault("agx-release"));
  const image = Repository.imageName(github.repository);
  const [first, ...rest] = plan.imageTags;
  if (first === undefined) {
    return yield* new PublishError({ description: `the ${plan.kind} has no image tag` });
  }
  const atHead = plan.headTags.length > 0 && (yield* github.branchHead(yield* branch)) === plan.sha;
  const tags = [first, ...rest, ...(atHead ? plan.headTags : [])];

  yield* process.run("skopeo", ["login", Repository.registry, "--username", actor, "--password-stdin"], {
    stdin: Redacted.value(token),
  });
  const directory = yield* fs
    .makeTempDirectoryScoped()
    .pipe(Effect.catchTag("PlatformError", (e) => Effect.fail(platformFailure(e))));
  const digestFile = `${directory}/digest`;
  yield* process.run("skopeo", [
    "copy",
    "--all",
    "--preserve-digests",
    "--digestfile",
    digestFile,
    `oci-archive:${archive}`,
    `docker://${image}:${first}`,
  ]);
  const digest = (yield* fs
    .readFileString(digestFile)
    .pipe(Effect.catchTag("PlatformError", (e) => Effect.fail(platformFailure(e))))).trim();
  if (!digest.startsWith("sha256:")) {
    return yield* new PublishError({ description: `skopeo reported the digest ${digest}` });
  }
  for (const tag of tags.slice(1)) {
    yield* process.run("skopeo", [
      "copy",
      "--all",
      "--preserve-digests",
      `docker://${image}@${digest}`,
      `docker://${image}:${tag}`,
    ]);
  }
  yield* Console.log(`pushed ${image}@${digest} as ${tags.join(", ")}`);
  return { name: image, tags, digest } satisfies ReleaseNotes.PushedImage;
}, Effect.scoped);

/**
 * Makes the plan's GitHub release with the archives in `dist/` and `notes`: a draft first, its assets uploaded, then
 * published, which makes its tag at the plan's commit. A run again after a failure takes over the release it left,
 * draft or not, and uploads every asset again.
 */
export const release = Effect.fn("Publish.release")(function* (
  plan: Version.Plan,
  notes: string,
  dist: string = Build.distDirectory,
) {
  const github = yield* GitHub.GitHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const input = {
    tag: plan.tag,
    target: plan.sha,
    title: plan.title,
    notes,
    prerelease: plan.kind !== "release",
  };
  const existing = (yield* github.releases).find((each) => each.tag_name === plan.tag);
  const draft =
    existing === undefined ? yield* github.createDraftRelease(input) : yield* github.updateRelease(existing.id, input);
  for (const name of Version.assetNames(plan.archiveVersion)) {
    const content = yield* fs
      .readFile(path.join(dist, name))
      .pipe(Effect.catchTag("PlatformError", (e) => Effect.fail(platformFailure(e))));
    for (const asset of draft.assets.filter((each) => each.name === name)) {
      yield* github.deleteAsset(asset.id);
    }
    yield* Console.log(`uploading ${name}`);
    yield* github.uploadAsset(draft, name, content);
  }
  const published = draft.draft ? yield* github.publishRelease(draft.id, plan.kind === "release") : draft;
  yield* Console.log(`published ${published.html_url}`);
  return published;
});

/**
 * Publishes a plan whose archives and image were built: pushes the image, makes the release with the image in its
 * notes, then lets go of what this one replaces: a nightly prunes all but the newest nightlies, a preview deletes its
 * pull request's older ones.
 */
export const publish = Effect.fn("Publish.publish")(function* (plan: Version.Plan, archive: string) {
  const fs = yield* FileSystem.FileSystem;
  const image = yield* pushImage(plan, archive);
  const changelog =
    plan.kind === "release"
      ? yield* fs
          .readFileString("CHANGELOG.md")
          .pipe(Effect.catchTag("PlatformError", (e) => Effect.fail(platformFailure(e))))
      : "";
  yield* release(plan, ReleaseNotes.render(plan, changelog, image));
  const options = { dryRun: false };
  switch (plan.kind) {
    case "release":
      return;
    case "nightly":
      return yield* Cleanup.failOnErrors(yield* Cleanup.nightlies(Retention.nightliesKept, options));
    case "preview":
      return yield* Cleanup.failOnErrors(
        yield* Cleanup.previewsOf(plan.pullRequest ?? 0, { tag: plan.tag, digest: image.digest }, options),
      );
  }
});
