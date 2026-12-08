import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Order from "effect/Order";
import type { PackageVersion } from "./GitHub.ts";

/**
 * Which versions of the image each workflow deletes. A version is picked only when every tag it has is of the kind
 * being deleted, so an image also tagged otherwise (a release, `latest`) stays; untagged versions are never picked,
 * they go with the index that lists them (`childrenOf`).
 */

const tagsOf = (version: PackageVersion) => version.metadata.container.tags;

const allTags = (version: PackageVersion, predicate: (tag: string) => boolean) =>
  tagsOf(version).length > 0 && tagsOf(version).every(predicate);

const previewTag = /^pr-(\d+)(?:-|$)/;

/** The pull request a preview tag (`pr-<number>`, `pr-<number>-<commit>`) is of, as written in the tag. */
const previewOf = (tag: string): string | undefined => previewTag.exec(tag)?.[1];

/** The previews of a pull request, but the one with digest `keep` (the one just pushed), when given. */
export const previews = (
  versions: ReadonlyArray<PackageVersion>,
  pullRequest: number,
  keep?: string,
): ReadonlyArray<PackageVersion> =>
  versions.filter(
    (version) => version.name !== keep && allTags(version, (tag) => previewOf(tag) === String(pullRequest)),
  );

/** The previews of pull requests that are not open (any more). */
export const closedPreviews = (
  versions: ReadonlyArray<PackageVersion>,
  openPullRequests: ReadonlyArray<number>,
): ReadonlyArray<PackageVersion> =>
  versions.filter((version) =>
    allTags(version, (tag) => {
      const pullRequest = previewOf(tag);
      return pullRequest !== undefined && !openPullRequests.includes(Number(pullRequest));
    }),
  );

const newestFirst = Order.flip(Order.mapInput(DateTime.Order, (version: PackageVersion) => version.created_at));

/** The nightlies (`nightly`, `nightly-…`) but the `keep` newest. */
export const staleNightlies = (versions: ReadonlyArray<PackageVersion>, keep: number): ReadonlyArray<PackageVersion> =>
  Arr.sort(
    versions.filter((version) => allTags(version, (tag) => tag === "nightly" || tag.startsWith("nightly-"))),
    newestFirst,
  ).slice(keep);

/**
 * The untagged versions among an index's manifests. A platform manifest is only ever under one index: every build
 * labels its image with its own version and commit, so deleting it with its index takes nothing another one needs.
 */
export const childrenOf = (
  versions: ReadonlyArray<PackageVersion>,
  digests: ReadonlyArray<string>,
): ReadonlyArray<PackageVersion> =>
  versions.filter((version) => tagsOf(version).length === 0 && digests.includes(version.name));
