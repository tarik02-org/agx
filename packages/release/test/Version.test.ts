import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Version from "../src/Version.ts";

const v = (text: string) => Option.getOrThrow(Version.parse(text));

describe("Version", () => {
  it("parses x.y.z only", () => {
    expect(Version.parse("0.2.2")).toEqual(Option.some({ major: 0, minor: 2, patch: 2 }));
    expect(Version.fromTag("v1.10.0")).toEqual(Option.some({ major: 1, minor: 10, patch: 0 }));
    for (const text of ["0.2", "0.2.2-rc.1", "v0.2.2", "01.2.3", "0.2.2+nightly.3.abc"]) {
      expect(Version.parse(text)).toEqual(Option.none());
    }
    expect(Version.fromTag("nightly-0.2.2.3-f3e38b7")).toEqual(Option.none());
  });

  it("raises 0.x versions by minor for a breaking change, and 1.0.0 and later by major", () => {
    expect(Version.format(Version.bump(v("0.2.2"), "patch"))).toBe("0.2.3");
    expect(Version.format(Version.bump(v("0.2.2"), "minor"))).toBe("0.3.0");
    expect(Version.format(Version.bump(v("0.2.2"), "major"))).toBe("0.3.0");
    expect(Version.format(Version.bump(v("1.2.3"), "major"))).toBe("2.0.0");
    expect(Version.format(Version.bump(v("1.2.3"), "minor"))).toBe("1.3.0");
    expect(Version.maxBump("patch", "minor")).toBe("minor");
    expect(Version.maxBump("major", "minor")).toBe("major");
  });

  it("orders versions", () => {
    expect(Version.compare(v("0.3.0"), v("0.2.9"))).toBeGreaterThan(0);
    expect(Version.compare(v("0.2.2"), v("0.2.2"))).toBe(0);
    expect(Version.compare(v("0.10.0"), v("1.0.0"))).toBeLessThan(0);
  });

  it("names a release v<version>, its archives by version, and its image by version, minor and latest", () => {
    expect(Version.release(v("0.3.0"), "abc")).toEqual({
      kind: "release",
      version: "0.3.0",
      tag: "v0.3.0",
      archiveVersion: "0.3.0",
      title: "v0.3.0",
      sha: "abc",
      imageTags: ["0.3.0", "0.3", "latest"],
      headTags: [],
    });
  });

  it("names a nightly after the last release and the commits since, as the workflows did", () => {
    expect(Version.nightly({ base: v("0.2.2"), commits: 3, sha: "f3e38b7ccaf6", shortSha: "f3e38b7" })).toEqual({
      kind: "nightly",
      version: "0.2.2+nightly.3.f3e38b7",
      tag: "nightly-0.2.2.3-f3e38b7",
      archiveVersion: "nightly",
      title: "Nightly 0.2.2+nightly.3.f3e38b7",
      sha: "f3e38b7ccaf6",
      imageTags: ["nightly-0.2.2.3-f3e38b7"],
      headTags: ["nightly"],
    });
    expect(Version.nightly({ base: Version.zero, commits: 170, sha: "c3e3b38", shortSha: "c3e3b38" }).tag).toBe(
      "nightly-0.0.0.170-c3e3b38",
    );
  });

  it("names a preview after its pull request and run", () => {
    expect(
      Version.preview({ base: v("0.2.2"), pullRequest: 96, run: 12, sha: "abc1234ff", shortSha: "abc1234" }),
    ).toEqual({
      kind: "preview",
      version: "0.2.2+pr.96.12.abc1234",
      tag: "preview-96.12-abc1234",
      archiveVersion: "preview",
      title: "Preview 0.2.2+pr.96.12.abc1234",
      sha: "abc1234ff",
      pullRequest: 96,
      imageTags: ["preview-96.12-abc1234", "pr-96"],
      headTags: [],
    });
  });

  it("names the assets as the releases mise installs from have them", () => {
    expect(Version.assetNames("0.2.2")).toEqual([
      "agx_0.2.2_darwin_amd64.tar.gz",
      "agx_0.2.2_darwin_arm64.tar.gz",
      "agx_0.2.2_linux_amd64.tar.gz",
      "agx_0.2.2_linux_arm64.tar.gz",
      "agx_0.2.2_windows_amd64.zip",
      "agx_0.2.2_windows_arm64.zip",
      "checksums.txt",
    ]);
    expect(Version.assetNames("nightly")[0]).toBe("agx_nightly_darwin_amd64.tar.gz");
  });
});
