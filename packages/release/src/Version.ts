import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Versions, tags and names of what a release run publishes. One version covers the agx binaries and the hub's image.
 *
 * - A release is `v<version>`; its archives are `agx_<version>_<os>_<arch>`.
 * - A nightly is `nightly-<last release>.<commits since>-<commit>`, version `<last release>+nightly.<commits>.<commit>`;
 *   the daemon orders nightlies of one release by that commit count. Its archives are `agx_nightly_<os>_<arch>`.
 * - A preview is `preview-<pull request>.<run>-<commit>`, version `<last release>+pr.<pull request>.<run>.<commit>`;
 *   its archives are `agx_preview_<os>_<arch>`.
 *
 * `<commit>` is `git rev-parse --short`. Nightlies and previews are prereleases, so `releases/latest` (and with it
 * mise's `github:` backend) only ever finds a release.
 */

/** A `major.minor.patch` version, without prerelease or build parts. */
export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const parse = (text: string): Option.Option<Semver> => {
  const match = semverPattern.exec(text);
  return match === null
    ? Option.none()
    : Option.some({ major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) });
};

/** A stable release's tag, `v<major>.<minor>.<patch>`, as its version. */
export const fromTag = (tag: string): Option.Option<Semver> =>
  tag.startsWith("v") ? parse(tag.slice(1)) : Option.none();

export const format = (version: Semver): string => `${version.major}.${version.minor}.${version.patch}`;

export const compare = (left: Semver, right: Semver): number =>
  left.major - right.major || left.minor - right.minor || left.patch - right.patch;

export const zero: Semver = { major: 0, minor: 0, patch: 0 };

/** How much a change raises the version, as a changeset says. */
export const Bump = Schema.Literals(["patch", "minor", "major"]);
export type Bump = typeof Bump.Type;

const bumpRank: Record<Bump, number> = { patch: 0, minor: 1, major: 2 };

/** The larger of two bumps. */
export const maxBump = (left: Bump, right: Bump): Bump => (bumpRank[left] >= bumpRank[right] ? left : right);

/**
 * The version after `version` for a change of `bump`. Before 1.0.0 a major change raises the minor version, `0.2.2` to
 * `0.3.0`, as a minor one does: 1.0.0 is cut on purpose, never by a changeset.
 */
export const bump = (version: Semver, change: Bump): Semver => {
  const effective = version.major === 0 && change === "major" ? "minor" : change;
  switch (effective) {
    case "major":
      return { major: version.major + 1, minor: 0, patch: 0 };
    case "minor":
      return { major: version.major, minor: version.minor + 1, patch: 0 };
    case "patch":
      return { major: version.major, minor: version.minor, patch: version.patch + 1 };
  }
};

export const Kind = Schema.Literals(["release", "nightly", "preview"]);
export type Kind = typeof Kind.Type;

/**
 * What one run publishes: decided by `plan` before anything is built, then passed to the build and publish jobs as
 * JSON.
 */
export const Plan = Schema.Struct({
  kind: Kind,
  /** The version the binaries and the image report. */
  version: Schema.String,
  /** The Git tag and GitHub release. */
  tag: Schema.String,
  /** The version part of the archives' names. */
  archiveVersion: Schema.String,
  title: Schema.String,
  /** The commit built. */
  sha: Schema.String,
  /** The pull request a preview is of. */
  pullRequest: Schema.optional(Schema.Int),
  /** The image's tags. */
  imageTags: Schema.Array(Schema.String),
  /** Further tags the image gets only while `sha` is still its branch's head. */
  headTags: Schema.Array(Schema.String),
});
export type Plan = typeof Plan.Type;

export const PlanJson = Schema.fromJsonString(Plan);

export const release = (version: Semver, sha: string): Plan => {
  const text = format(version);
  return {
    kind: "release",
    version: text,
    tag: `v${text}`,
    archiveVersion: text,
    title: `v${text}`,
    sha,
    imageTags: [text, `${version.major}.${version.minor}`, "latest"],
    headTags: [],
  };
};

export interface NightlyInput {
  /** The last release before the commit, `0.0.0` without one. */
  readonly base: Semver;
  /** Commits since that release (all of them without one). */
  readonly commits: number;
  readonly sha: string;
  readonly shortSha: string;
}

export const nightly = ({ base, commits, sha, shortSha }: NightlyInput): Plan => {
  const version = `${format(base)}+nightly.${commits}.${shortSha}`;
  const tag = `nightly-${format(base)}.${commits}-${shortSha}`;
  return {
    kind: "nightly",
    version,
    tag,
    archiveVersion: "nightly",
    title: `Nightly ${version}`,
    sha,
    imageTags: [tag],
    headTags: ["nightly"],
  };
};

export interface PreviewInput {
  readonly base: Semver;
  readonly pullRequest: number;
  /** The workflow run's number, so each push gets a preview of its own. */
  readonly run: number;
  readonly sha: string;
  readonly shortSha: string;
}

export const preview = ({ base, pullRequest, run, sha, shortSha }: PreviewInput): Plan => {
  const version = `${format(base)}+pr.${pullRequest}.${run}.${shortSha}`;
  return {
    kind: "preview",
    version,
    tag: `preview-${pullRequest}.${run}-${shortSha}`,
    archiveVersion: "preview",
    title: `Preview ${version}`,
    sha,
    pullRequest,
    imageTags: [`preview-${pullRequest}.${run}-${shortSha}`, `pr-${pullRequest}`],
    headTags: [],
  };
};

const platforms = [
  ["darwin", "amd64"],
  ["darwin", "arm64"],
  ["linux", "amd64"],
  ["linux", "arm64"],
  ["windows", "amd64"],
  ["windows", "arm64"],
] as const;

/** Every file a run attaches to its GitHub release, as GoReleaser names them (`.goreleaser.yaml`). */
export const assetNames = (archiveVersion: string): ReadonlyArray<string> => [
  ...platforms.map(([os, arch]) => `agx_${archiveVersion}_${os}_${arch}.${os === "windows" ? "zip" : "tar.gz"}`),
  "checksums.txt",
];
