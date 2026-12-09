import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Build from "./Build.ts";
import * as Cleanup from "./Cleanup.ts";
import * as GitHubGit from "./GitHubGit.ts";
import * as GitHubReleases from "./GitHubReleases.ts";
import * as Process from "./Process.ts";
import * as ReleaseNotes from "./ReleaseNotes.ts";
import * as Repository from "./Repository.ts";
import * as Retention from "./Retention.ts";
import * as Version from "./Version.ts";
import { CurrentRepository } from "./CurrentRepository.ts";

export const NoImageTag = Schema.TaggedStruct("NoImageTag", { kind: Version.Kind });
export const InvalidDigest = Schema.TaggedStruct("InvalidDigest", { image: Schema.String, digest: Schema.String });

/** Publishing could not go on: a plan without an image tag, or a push that reported no digest. */
export class PublishError extends Schema.TaggedError<PublishError>()("PublishError", {
  reason: Schema.Union([NoImageTag, InvalidDigest]),
}) {
  override get message(): string {
    return Match.valueTags(this.reason, {
      NoImageTag: (reason) => `the ${reason.kind} has no image tag`,
      InvalidDigest: (reason) => `skopeo reported no sha256 digest for ${reason.image}`,
    });
  }
}

/** Where a publish run stands, from its environment (`Repository.releaseBranch`, `Repository.actor`). */
export interface PublishOptions {
  /** The branch nightlies are built from; `:nightly` follows its head. */
  readonly branch: string;
  /** The user name the registry login gives. */
  readonly actor: string;
}

/**
 * Pushes the OCI archive of the hub's image under the plan's tags, with skopeo: the archive once, under its first tag,
 * then the other tags onto that digest. A head tag (`:nightly`) moves only while the plan's commit is still the
 * branch's head, as a nightly of an older commit can finish after a newer one's.
 */
export const pushImage = Effect.fn("Publish.pushImage")(function* (
  plan: Version.Plan,
  archive: string,
  options: PublishOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const repository = yield* CurrentRepository;
  const token = yield* Repository.token;
  const { actor, branch } = options;
  const image = Repository.imageName(repository);
  const [first, ...rest] = plan.imageTags;
  if (first === undefined) {
    return yield* new PublishError({ reason: NoImageTag.make({ kind: plan.kind }) });
  }
  const atHead = plan.headTags.length > 0 && (yield* GitHubGit.getRef(repository, `heads/${branch}`)) === plan.sha;
  const tags = [first, ...rest, ...(atHead ? plan.headTags : [])];

  yield* ChildProcess.make("skopeo", ["login", Repository.registry, "--username", actor, "--password-stdin"], {
    stdin: Stream.make(Redacted.value(token)).pipe(Stream.encodeText),
    stdout: "inherit",
    stderr: "inherit",
  }).pipe(Process.exitOk);
  const directory = yield* fs.makeTempDirectoryScoped();
  const digestFile = `${directory}/digest`;
  yield* ChildProcess.make(
    "skopeo",
    [
      "copy",
      "--all",
      "--preserve-digests",
      "--digestfile",
      digestFile,
      `oci-archive:${archive}`,
      `docker://${image}:${first}`,
    ],
    { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  ).pipe(Process.exitOk);
  const digest = (yield* fs.readFileString(digestFile)).trim();
  if (!digest.startsWith("sha256:")) {
    return yield* new PublishError({ reason: InvalidDigest.make({ image: `${image}:${first}`, digest }) });
  }
  for (const tag of tags.slice(1)) {
    yield* ChildProcess.make(
      "skopeo",
      ["copy", "--all", "--preserve-digests", `docker://${image}@${digest}`, `docker://${image}:${tag}`],
      { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
    ).pipe(Process.exitOk);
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
  const repository = yield* CurrentRepository;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const input = {
    tag: plan.tag,
    target: plan.sha,
    title: plan.title,
    notes,
    prerelease: plan.kind !== "release",
  };
  const existing = (yield* GitHubReleases.list(repository)).find((each) => each.tag_name === plan.tag);
  const draft =
    existing === undefined
      ? yield* GitHubReleases.createDraft(repository, input)
      : yield* GitHubReleases.update(repository, existing.id, input);
  for (const name of Version.assetNames(plan.archiveVersion)) {
    const content = yield* fs.readFile(path.join(dist, name));
    for (const asset of draft.assets.filter((each) => each.name === name)) {
      // An asset already gone is fine.
      yield* GitHubReleases.deleteAsset(repository, asset.id).pipe(Effect.catchTag("NotFound", () => Effect.void));
    }
    yield* Console.log(`uploading ${name}`);
    yield* GitHubReleases.uploadAsset(draft, name, content);
  }
  const published = draft.draft ? yield* GitHubReleases.publish(repository, draft.id, plan.kind === "release") : draft;
  yield* Console.log(`published ${published.html_url}`);
  return published;
});

/**
 * Publishes a plan whose archives and image were built: pushes the image, makes the release with the image in its
 * notes, then lets go of what this one replaces: a nightly prunes all but the newest nightlies, a preview deletes its
 * pull request's older ones.
 */
export const publish = Effect.fn("Publish.publish")(function* (
  plan: Version.Plan,
  archive: string,
  publishing: PublishOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const image = yield* pushImage(plan, archive, publishing);
  const changelog = plan.kind === "release" ? yield* fs.readFileString("CHANGELOG.md") : "";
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
