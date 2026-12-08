import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Retention from "../src/Retention.ts";

const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 0, day));

const release = (id: number, tag_name: string, minute = id): Retention.Release => ({
  id,
  tag_name,
  created_at: at(minute),
});

const image = (id: number, tags: ReadonlyArray<string>, minute = id): Retention.PackageVersion => ({
  id,
  name: `sha256:${id}`,
  created_at: at(minute),
  metadata: { container: { tags } },
});

const tagsOf = (releases: ReadonlyArray<Retention.Release>) => releases.map((each) => each.tag_name);
const idsOf = (versions: ReadonlyArray<Retention.PackageVersion>) => versions.map((each) => each.id);

describe("Retention", () => {
  it("keeps the 15 newest nightly releases and never a release or a preview", () => {
    const nightlies = Array.from({ length: 20 }, (_, n) => release(n + 1, `nightly-0.2.2.${n + 1}-abc${n}`));
    const others = [release(100, "v0.2.2", 0), release(101, "preview-96.1-abc", 0)];
    const stale = Retention.staleNightlyReleases([...others, ...nightlies], Retention.nightliesKept);
    expect(Retention.nightliesKept).toBe(15);
    expect(tagsOf(stale)).toEqual([
      "nightly-0.2.2.5-abc4",
      "nightly-0.2.2.4-abc3",
      "nightly-0.2.2.3-abc2",
      "nightly-0.2.2.2-abc1",
      "nightly-0.2.2.1-abc0",
    ]);
    expect(Retention.staleNightlyReleases(nightlies.slice(0, 15), 15)).toEqual([]);
  });

  it("reads the pull request of a preview tag, old and new", () => {
    expect(Retention.previewOf("preview-96.12-abc1234")).toBe(96);
    expect(Retention.previewOf("pr-96")).toBe(96);
    expect(Retention.previewOf("pr-96-0123456789ab")).toBe(96);
    for (const tag of ["nightly-0.2.2.3-abc", "v0.3.0", "pr-", "preview-96", "latest", "0.3"]) {
      expect(Retention.previewOf(tag)).toBeUndefined();
    }
  });

  it("picks a pull request's preview releases but the one just published", () => {
    const releases = [
      release(1, "preview-96.10-aaa"),
      release(2, "preview-96.11-bbb"),
      release(3, "preview-960.1-ccc"),
      release(4, "preview-97.1-ddd"),
      release(5, "v0.2.2"),
    ];
    expect(tagsOf(Retention.previewReleases(releases, 96, "preview-96.11-bbb"))).toEqual(["preview-96.10-aaa"]);
    expect(tagsOf(Retention.previewReleases(releases, 96))).toEqual(["preview-96.10-aaa", "preview-96.11-bbb"]);
  });

  it("picks the preview releases of pull requests no longer open", () => {
    const releases = [release(1, "preview-96.10-aaa"), release(2, "preview-97.1-bbb"), release(3, "nightly-0.2.2.1-c")];
    expect(tagsOf(Retention.closedPreviewReleases(releases, [97]))).toEqual(["preview-96.10-aaa"]);
  });

  it("keeps the 15 newest nightly images, and any image also tagged otherwise", () => {
    const nightlies = Array.from({ length: 17 }, (_, n) => image(n + 1, [`nightly-0.2.2.${n + 1}-abc`]));
    const newest = image(18, ["nightly-0.2.2.18-abc", "nightly"]);
    const released = image(0, ["nightly-0.2.1.9-abc", "0.2.2"], 0);
    const formerHub = image(19, ["nightly-0123456789ab"], -1);
    const stale = Retention.staleNightlyImages([released, formerHub, newest, ...nightlies], 15);
    expect(idsOf(stale)).toEqual([3, 2, 1, 19]);
  });

  it("picks a pull request's preview images, the hub's former tags included, but the one just pushed", () => {
    const versions = [
      image(1, ["preview-96.10-aaa"]),
      image(2, ["preview-96.11-bbb", "pr-96"]),
      image(3, ["pr-96-0123456789ab"]),
      image(4, ["pr-960"]),
      image(5, ["preview-96.9-ccc", "0.3.0"]),
      image(6, []),
    ];
    expect(idsOf(Retention.previewImages(versions, 96, "sha256:2"))).toEqual([1, 3]);
    expect(idsOf(Retention.closedPreviewImages(versions, [96]))).toEqual([4]);
    expect(idsOf(Retention.closedPreviewImages(versions, []))).toEqual([1, 2, 3, 4]);
  });

  it("deletes an index's untagged manifests with it", () => {
    const versions = [image(1, ["nightly-x"]), image(2, []), image(3, []), image(4, ["latest"])];
    expect(idsOf(Retention.childrenOf(versions, ["sha256:2", "sha256:4", "sha256:9"]))).toEqual([2]);
  });
});
