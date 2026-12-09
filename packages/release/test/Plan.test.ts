import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Plan from "../src/Plan.ts";
import * as Process from "../src/Process.ts";
import { ProcessLive } from "../src/ProcessLive.ts";

/** A Git repository of its own in a temporary directory, with commits that set the project's version. */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* Process.Process;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "agx-release-plan-" });
  const git = (...args: ReadonlyArray<string>) =>
    process.output("git", ["-C", directory, ...args], {
      env: {
        GIT_AUTHOR_NAME: "Olivia",
        GIT_AUTHOR_EMAIL: "olivia@example.com",
        GIT_COMMITTER_NAME: "Olivia",
        GIT_COMMITTER_EMAIL: "olivia@example.com",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  yield* git("init", "--quiet", "--initial-branch=master");
  const commit = Effect.fn(function* (version: string, message: string) {
    yield* fs.writeFileString(
      path.join(directory, "package.json"),
      `{\n  "name": "agx-workspace",\n  "version": "${version}"\n}\n`,
    );
    yield* git("add", "package.json");
    yield* git("commit", "--quiet", "--allow-empty", "-m", message);
  });
  return { directory, git, commit };
});

const layer = Layer.provideMerge(ProcessLive, NodeServices.layer);

describe("Plan.branch", () => {
  it.effect(
    "publishes a nightly of commits after a release, numbered by the commits since",
    () =>
      Effect.gen(function* () {
        const repo = yield* repository;
        yield* repo.commit("0.2.2", "chore: release 0.2.2");
        yield* repo.git("tag", "v0.2.2");
        yield* repo.git("tag", "nightly-0.2.1.3-abcdef0");
        yield* repo.commit("0.2.2", "feat: one");
        yield* repo.commit("0.2.2", "fix: two");
        const short = (yield* repo.git("rev-parse", "--short", "HEAD")).trim();
        const sha = (yield* repo.git("rev-parse", "HEAD")).trim();
        expect(yield* Plan.branch(repo.directory, "HEAD")).toEqual({
          kind: "nightly",
          version: `0.2.2+nightly.2.${short}`,
          tag: `nightly-0.2.2.2-${short}`,
          archiveVersion: "nightly",
          title: `Nightly 0.2.2+nightly.2.${short}`,
          sha,
          imageTags: [`nightly-0.2.2.2-${short}`],
          headTags: ["nightly"],
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
    30_000,
  );

  it.effect(
    "publishes a release once the version pull request raised the version past the last tag",
    () =>
      Effect.gen(function* () {
        const repo = yield* repository;
        yield* repo.commit("0.2.2", "chore: release 0.2.2");
        yield* repo.git("tag", "v0.2.2");
        yield* repo.commit("0.3.0", "chore: release 0.3.0");
        const plan = yield* Plan.branch(repo.directory, "HEAD");
        expect(plan.kind).toBe("release");
        expect(plan.tag).toBe("v0.3.0");
        expect(plan.imageTags).toEqual(["0.3.0", "0.3", "latest"]);
        // Once tagged, the same commit is a nightly's again.
        yield* repo.git("tag", "v0.3.0");
        yield* repo.commit("0.3.0", "fix: after");
        expect((yield* Plan.branch(repo.directory, "HEAD")).tag).toMatch(/^nightly-0\.3\.0\.1-[0-9a-f]{7,}$/);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    30_000,
  );

  it.effect(
    "counts every commit before the first release",
    () =>
      Effect.gen(function* () {
        const repo = yield* repository;
        yield* repo.commit("0.0.0", "feat: one");
        yield* repo.commit("0.0.0", "feat: two");
        const plan = yield* Plan.branch(repo.directory, "HEAD");
        expect(plan.version).toMatch(/^0\.0\.0\+nightly\.2\.[0-9a-f]{7,}$/);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    30_000,
  );
});
