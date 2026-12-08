import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

/**
 * Which GitHub releases and image versions the cleanups delete. Nightlies are kept to the newest few; a pull request's
 * previews go when a newer one is published or the pull request is closed. Stable releases are never picked.
 */

/** How many nightlies (releases, their tags and their images) are kept. */
export const nightliesKept = 15;

/** A GitHub release, as far as retention looks at it. */
export const Release = Schema.Struct({
  id: Schema.Int,
  tag_name: Schema.String,
  created_at: Schema.DateTimeUtcFromString,
});
export type Release = typeof Release.Type;

/** A version of a container package: one manifest, by digest, with the tags pointing at it (none for a child). */
export const PackageVersion = Schema.Struct({
  id: Schema.Int,
  /** The manifest's digest, `sha256:…`. */
  name: Schema.String,
  created_at: Schema.DateTimeUtcFromString,
  metadata: Schema.Struct({
    container: Schema.Struct({ tags: Schema.Array(Schema.String) }),
  }),
});
export type PackageVersion = typeof PackageVersion.Type;

const isNightlyTag = (tag: string) => tag === "nightly" || tag.startsWith("nightly-");

/**
 * The pull request a preview's release tag or image tag is of: `preview-<number>.<run>-<commit>` (release and
 * image), `pr-<number>` and the hub's former `pr-<number>-<commit>` (image).
 */
export const previewOf = (tag: string): number | undefined => {
  const match = /^preview-(\d+)\.\d+-[0-9a-f]+$/.exec(tag) ?? /^pr-(\d+)(?:-[0-9a-f]+)?$/.exec(tag);
  return match?.[1] === undefined ? undefined : Number(match[1]);
};

const newestFirst = <A extends { readonly created_at: DateTime.Utc }>() =>
  Order.flip(Order.mapInput(DateTime.Order, (each: A) => each.created_at));

/** The nightly releases but the `keep` newest. */
export const staleNightlyReleases = <R extends Release>(releases: ReadonlyArray<R>, keep: number): ReadonlyArray<R> =>
  Arr.sort(
    releases.filter((release) => release.tag_name.startsWith("nightly-")),
    newestFirst<R>(),
  ).slice(keep);

/** A pull request's preview releases, but the one tagged `keep` (the one just published), when given. */
export const previewReleases = <R extends Release>(
  releases: ReadonlyArray<R>,
  pullRequest: number,
  keep?: string,
): ReadonlyArray<R> =>
  releases.filter(
    (release) =>
      release.tag_name !== keep &&
      release.tag_name.startsWith("preview-") &&
      previewOf(release.tag_name) === pullRequest,
  );

/** The preview releases of pull requests that are not open (any more). */
export const closedPreviewReleases = <R extends Release>(
  releases: ReadonlyArray<R>,
  openPullRequests: ReadonlyArray<number>,
): ReadonlyArray<R> =>
  releases.filter((release) => {
    const pullRequest = release.tag_name.startsWith("preview-") ? previewOf(release.tag_name) : undefined;
    return pullRequest !== undefined && !openPullRequests.includes(pullRequest);
  });

/*
 * Image versions are picked only when every tag they have is of the kind being deleted, so an image also tagged
 * otherwise (a release, `latest`) stays; untagged versions are never picked, they go with the index that lists them
 * (`childrenOf`).
 */

const tagsOf = (version: PackageVersion) => version.metadata.container.tags;

const allTags = (version: PackageVersion, predicate: (tag: string) => boolean) =>
  tagsOf(version).length > 0 && tagsOf(version).every(predicate);

/** The nightly images (`nightly`, `nightly-…`) but the `keep` newest. */
export const staleNightlyImages = (
  versions: ReadonlyArray<PackageVersion>,
  keep: number,
): ReadonlyArray<PackageVersion> =>
  Arr.sort(
    versions.filter((version) => allTags(version, isNightlyTag)),
    newestFirst<PackageVersion>(),
  ).slice(keep);

/** A pull request's preview images, but the one with digest `keep` (the one just pushed), when given. */
export const previewImages = (
  versions: ReadonlyArray<PackageVersion>,
  pullRequest: number,
  keep?: string,
): ReadonlyArray<PackageVersion> =>
  versions.filter((version) => version.name !== keep && allTags(version, (tag) => previewOf(tag) === pullRequest));

/** The preview images of pull requests that are not open (any more). */
export const closedPreviewImages = (
  versions: ReadonlyArray<PackageVersion>,
  openPullRequests: ReadonlyArray<number>,
): ReadonlyArray<PackageVersion> =>
  versions.filter((version) =>
    allTags(version, (tag) => {
      const pullRequest = previewOf(tag);
      return pullRequest !== undefined && !openPullRequests.includes(pullRequest);
    }),
  );

/**
 * The untagged versions among an index's manifests. A platform manifest is only ever under one index: every build
 * labels its image with its own version and commit, so deleting it with its index takes nothing another one needs.
 */
export const childrenOf = (
  versions: ReadonlyArray<PackageVersion>,
  digests: ReadonlyArray<string>,
): ReadonlyArray<PackageVersion> =>
  versions.filter((version) => tagsOf(version).length === 0 && digests.includes(version.name));
