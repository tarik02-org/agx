import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import type { PackageVersion } from "../src/GitHub.ts";
import * as ImageVersions from "../src/ImageVersions.ts";

let nextId = 1;
const version = (name: string, tags: ReadonlyArray<string>, created = "2026-01-01T00:00:00Z"): PackageVersion => ({
  id: nextId++,
  name,
  created_at: DateTime.makeUnsafe(created),
  metadata: { container: { tags } },
});

const names = (versions: ReadonlyArray<PackageVersion>) => versions.map((each) => each.name);

describe("ImageVersions", () => {
  const versions = [
    version("sha256:pr12", ["pr-12", "pr-12-abc123"]),
    version("sha256:pr12-old", ["pr-12-def456"]),
    version("sha256:pr123", ["pr-123"]),
    version("sha256:pr12-released", ["pr-12-fed654", "v1.0.0"]),
    version("sha256:pr7", ["pr-7"]),
    version("sha256:child", []),
    version("sha256:release", ["v1.0.0", "latest"]),
  ];

  it("picks a pull request's previews, not another's whose number starts the same", () => {
    expect(names(ImageVersions.previews(versions, 12))).toEqual(["sha256:pr12", "sha256:pr12-old"]);
  });

  it("keeps the preview just pushed", () => {
    expect(names(ImageVersions.previews(versions, 12, "sha256:pr12"))).toEqual(["sha256:pr12-old"]);
  });

  it("picks the previews of pull requests not open", () => {
    expect(names(ImageVersions.closedPreviews(versions, [12]))).toEqual(["sha256:pr123", "sha256:pr7"]);
  });

  it("prunes all nightlies but the newest, in any order", () => {
    const nightlies = [
      version("sha256:n2", ["nightly-20260102"], "2026-01-02T00:00:00Z"),
      version("sha256:n4", ["nightly", "nightly-20260104"], "2026-01-04T00:00:00Z"),
      version("sha256:n1", ["nightly-20260101"], "2026-01-01T00:00:00Z"),
      version("sha256:n3", ["nightly-20260103"], "2026-01-03T00:00:00Z"),
      version("sha256:kept", ["nightly-20251231", "v0.9.0"], "2025-12-31T00:00:00Z"),
      version("sha256:nightlyish", ["nightlybuild"], "2025-12-30T00:00:00Z"),
    ];
    expect(names(ImageVersions.staleNightlies(nightlies, 2))).toEqual(["sha256:n2", "sha256:n1"]);
    expect(names(ImageVersions.staleNightlies(nightlies, 10))).toEqual([]);
  });

  it("takes only the untagged versions of an index's manifests", () => {
    expect(names(ImageVersions.childrenOf(versions, ["sha256:child", "sha256:release", "sha256:gone"]))).toEqual([
      "sha256:child",
    ]);
  });
});
