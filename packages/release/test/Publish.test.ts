import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Cleanup from "../src/Cleanup.ts";
import * as Publish from "../src/Publish.ts";
import * as ReleaseNotes from "../src/ReleaseNotes.ts";
import * as Version from "../src/Version.ts";
import * as FakeGitHub from "./FakeGitHub.ts";

const { api } = FakeGitHub;
const repo = `${api}/repos/acme/agx`;
const uploads = "https://uploads.github.test/repos/acme/agx/releases";

const plan = Version.release(Option.getOrThrow(Version.parse("0.3.0")), "0123abc");

/** A `dist/` with every asset of the plan, each holding its own name. */
const dist = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "agx-release-dist-" });
  for (const name of Version.assetNames(plan.archiveVersion)) {
    yield* fs.writeFileString(path.join(directory, name), name);
  }
  return directory;
});

const image: ReleaseNotes.PushedImage = {
  name: "ghcr.io/acme/agx-hub",
  tags: ["0.3.0", "0.3", "latest"],
  digest: "sha256:feed",
};

describe("Publish.release", () => {
  it.effect("makes a draft, uploads every archive and the checksums, then publishes it as the latest release", () => {
    const fake = FakeGitHub.over({
      [`GET ${repo}/releases?per_page=100`]: () => Response.json([FakeGitHub.release(1, "v0.2.2")]),
      [`POST ${repo}/releases`]: () => Response.json(FakeGitHub.release(7, "v0.3.0", { draft: true }), { status: 201 }),
      ...Object.fromEntries(
        Version.assetNames("0.3.0").map((name) => [
          `POST ${uploads}/7/assets?name=${name}`,
          () => Response.json({ id: 1, name }, { status: 201 }),
        ]),
      ),
      [`PATCH ${repo}/releases/7`]: () => Response.json(FakeGitHub.release(7, "v0.3.0")),
    });
    return Effect.gen(function* () {
      const notes = ReleaseNotes.render(plan, "## [0.3.0](x) (2026-12-09)\n\n- Hub.\n", image);
      yield* Publish.release(plan, notes, yield* dist);
      const keys = fake.keys();
      expect(keys[0]).toBe(`GET ${repo}/releases?per_page=100`);
      expect(keys[1]).toBe(`POST ${repo}/releases`);
      expect(keys.filter((key) => key.startsWith(`POST ${uploads}`))).toHaveLength(7);
      expect(keys.at(-1)).toBe(`PATCH ${repo}/releases/7`);
      const created = fake.requests[1]?.body ?? "";
      expect(created).toContain('"tag_name":"v0.3.0"');
      expect(created).toContain('"target_commitish":"0123abc"');
      expect(created).toContain('"draft":true');
      expect(created).toContain('"prerelease":false');
      expect(created).toContain("docker pull ghcr.io/acme/agx-hub:0.3.0");
      expect(created).toContain("ghcr.io/acme/agx-hub@sha256:feed");
      expect(fake.requests.at(-1)?.body).toBe('{"draft":false,"make_latest":"true"}');
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(fake.layer, NodeServices.layer)));
  });

  it.effect("takes over the release a failed run left, replacing the assets it uploaded", () => {
    const nightly = Version.nightly({
      base: Option.getOrThrow(Version.parse("0.2.2")),
      commits: 3,
      sha: "f3e38b7ff",
      shortSha: "f3e38b7",
    });
    const fake = FakeGitHub.over({
      [`GET ${repo}/releases?per_page=100`]: () =>
        Response.json([
          FakeGitHub.release(9, nightly.tag, { draft: true, assets: ["agx_nightly_linux_amd64.tar.gz"] }),
        ]),
      [`PATCH ${repo}/releases/9`]: (body) =>
        Response.json(
          FakeGitHub.release(9, nightly.tag, {
            draft: !body.includes('"draft":false'),
            assets: ["agx_nightly_linux_amd64.tar.gz"],
          }),
        ),
      [`DELETE ${repo}/releases/assets/900`]: FakeGitHub.noContent,
      ...Object.fromEntries(
        Version.assetNames("nightly").map((name) => [
          `POST ${uploads}/9/assets?name=${name}`,
          () => Response.json({ id: 1, name }, { status: 201 }),
        ]),
      ),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "agx-release-dist-" });
      for (const name of Version.assetNames("nightly")) {
        yield* fs.writeFileString(path.join(directory, name), name);
      }
      yield* Publish.release(nightly, "notes", directory);
      const keys = fake.keys();
      expect(keys).toContain(`DELETE ${repo}/releases/assets/900`);
      expect(keys.indexOf(`DELETE ${repo}/releases/assets/900`)).toBeLessThan(
        keys.indexOf(`POST ${uploads}/9/assets?name=agx_nightly_linux_amd64.tar.gz`),
      );
      expect(keys.filter((key) => key === `PATCH ${repo}/releases/9`)).toHaveLength(2);
      expect(fake.requests.at(-1)?.body).toBe('{"draft":false,"make_latest":"false"}');
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(fake.layer, NodeServices.layer)));
  });
});

describe("Cleanup", () => {
  it.effect("deletes all but the 15 newest nightly releases with their tags, and nothing in a dry run", () => {
    const nightlies = Array.from({ length: 17 }, (_, n) => ({
      ...FakeGitHub.release(n + 1, `nightly-0.2.2.${n + 1}-abc`),
      created_at: `2026-12-01T00:${String(n + 10).padStart(2, "0")}:00Z`,
    }));
    const fake = FakeGitHub.over({
      [`GET ${repo}/releases?per_page=100`]: () => Response.json([FakeGitHub.release(100, "v0.2.2"), ...nightlies]),
      [`DELETE ${repo}/releases/1`]: FakeGitHub.noContent,
      [`DELETE ${repo}/releases/2`]: FakeGitHub.noContent,
      [`DELETE ${repo}/git/refs/tags/nightly-0.2.2.1-abc`]: FakeGitHub.noContent,
      // A tag already gone is fine.
      [`GET ${api}/users/acme`]: () => Response.json({ type: "Organization" }),
    });
    return Effect.gen(function* () {
      expect(yield* Cleanup.releases((all) => Effect.succeed(all.slice(0, 0)), { dryRun: false })).toBe(0);
      expect(yield* Cleanup.nightlies(15, { dryRun: true })).toBe(0);
      expect(fake.keys().filter((key) => key.startsWith("DELETE"))).toEqual([]);
      expect(yield* Cleanup.nightlies(15, { dryRun: false })).toBe(0);
      expect(fake.keys().filter((key) => key.startsWith("DELETE"))).toEqual([
        `DELETE ${repo}/releases/2`,
        `DELETE ${repo}/git/refs/tags/nightly-0.2.2.2-abc`,
        `DELETE ${repo}/releases/1`,
        `DELETE ${repo}/git/refs/tags/nightly-0.2.2.1-abc`,
      ]);
    }).pipe(Effect.provide(fake.layer));
  });
});
