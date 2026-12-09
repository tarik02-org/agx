import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Build from "../src/Build.ts";
import * as ReleaseNotes from "../src/ReleaseNotes.ts";
import * as Version from "../src/Version.ts";

const base = Option.getOrThrow(Version.parse("0.2.2"));
const release = Version.release(Option.getOrThrow(Version.parse("0.3.0")), "0123abc");
const preview = Version.preview({ base, pullRequest: 96, run: 12, sha: "abc1234ff", shortSha: "abc1234" });
const nightly = Version.nightly({ base, commits: 3, sha: "f3e38b7ff", shortSha: "f3e38b7" });

const flagValues = (args: ReadonlyArray<string>, flag: string) =>
  args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));

describe("Build", () => {
  it("builds every kind as a GoReleaser snapshot with the planned version and archive names", () => {
    expect(Build.goreleaserCommand(release)).toEqual({
      args: ["release", "--snapshot", "--clean", "--skip=publish"],
      env: { SNAPSHOT_VERSION: "0.3.0", ARCHIVE_VERSION: "0.3.0" },
    });
    expect(Build.goreleaserCommand(nightly).env).toEqual({
      SNAPSHOT_VERSION: "0.2.2+nightly.3.f3e38b7",
      ARCHIVE_VERSION: "nightly",
    });
    expect(Build.goreleaserCommand(preview).env.ARCHIVE_VERSION).toBe("preview");
  });

  it("builds the hub's image for both platforms into an archive, attested unless a preview", () => {
    const args = Build.imageCommand(release, {
      output: "/tmp/image.tar",
      cache: true,
      source: "https://github.com/acme/agx",
    });
    expect(args.slice(0, 6)).toEqual([
      "buildx",
      "build",
      "--file",
      "packages/hub-server/Dockerfile",
      "--platform",
      "linux/amd64,linux/arm64",
    ]);
    expect(flagValues(args, "--build-arg")).toEqual(["AGX_HUB_VERSION=0.3.0"]);
    expect(flagValues(args, "--label")).toContain("org.opencontainers.image.source=https://github.com/acme/agx");
    expect(flagValues(args, "--label")).toContain("org.opencontainers.image.revision=0123abc");
    expect(flagValues(args, "--annotation")).toContain("index:org.opencontainers.image.version=0.3.0");
    expect(args).toContain("--provenance=mode=max");
    expect(args).toContain("--sbom=true");
    expect(flagValues(args, "--cache-from")).toEqual(["type=gha,scope=image"]);
    expect(flagValues(args, "--output")).toEqual(["type=oci,dest=/tmp/image.tar"]);
    expect(args.at(-1)).toBe(".");

    const previewArgs = Build.imageCommand(preview, { output: "x.tar", cache: false, source: "s" });
    expect(previewArgs).toContain("--provenance=false");
    expect(previewArgs).toContain("--sbom=false");
    expect(previewArgs).not.toContain("--cache-from");
  });
});

describe("ReleaseNotes", () => {
  const image: ReleaseNotes.PushedImage = {
    name: "ghcr.io/acme/agx-hub",
    tags: ["nightly-0.2.2.3-f3e38b7", "nightly"],
    digest: "sha256:feed",
  };

  it("gives a nightly's commit and version, then how to pull its image by tag and by digest", () => {
    expect(ReleaseNotes.render(nightly, "", image)).toBe(
      [
        "Built from f3e38b7ff on master. Version 0.2.2+nightly.3.f3e38b7; not a stable release.",
        "",
        "## agx hub image",
        "",
        "```sh",
        "docker pull ghcr.io/acme/agx-hub:nightly-0.2.2.3-f3e38b7",
        "```",
        "",
        "Pinned: `ghcr.io/acme/agx-hub@sha256:feed`",
        "",
        "Tags: `nightly-0.2.2.3-f3e38b7`, `nightly`. Platforms: `linux/amd64`, `linux/arm64`.",
        "",
      ].join("\n"),
    );
  });

  it("gives a release's changelog entry and a preview's pull request", () => {
    const changelog = "# Changelog\n\n## [0.3.0](x) (2026-12-09)\n\n### Minor changes\n\n- Hub.\n\n## 0.2.2\n\n- old\n";
    expect(ReleaseNotes.render(release, changelog, image).split("\n\n## agx hub image")[0]).toBe(
      "### Minor changes\n\n- Hub.",
    );
    expect(ReleaseNotes.render(preview, "", image)).toMatch(
      /^Built from abc1234ff of #96\. Version 0\.2\.2\+pr\.96\.12\.abc1234; not a release\. Deleted when #96 is closed\./,
    );
  });
});
