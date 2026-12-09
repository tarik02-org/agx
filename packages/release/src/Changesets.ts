import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Version from "./Version.ts";

const isBump = Schema.is(Version.Bump);

/**
 * Changesets: a pull request adds `.changeset/<name>.md` for each change users notice, in the changesets format with
 * one package, `agx`, the whole project's version:
 *
 *     ---
 *     "agx": minor
 *     ---
 *
 *     Launch Gemini through agx.
 *
 * The version pull request turns the pending ones into a version and a `CHANGELOG.md` entry and deletes them.
 */

/** The one package changesets name: the version of agx and the hub alike. */
export const packageName = "agx";

export const directory = ".changeset";

export interface Changeset {
  /** The file's name in `.changeset`, without `.md`. */
  readonly name: string;
  readonly bump: Version.Bump;
  readonly summary: string;
  /** The pull request that added it, when known. */
  readonly pullRequest?: number | undefined;
}

/** A changeset file that does not say what it changes the way the format says to. */
export class ChangesetError extends Schema.TaggedError<ChangesetError>()("ChangesetError", {
  file: Schema.String,
  description: Schema.String,
}) {
  override get message(): string {
    return `${directory}/${this.file}: ${this.description}`;
  }
}

/** Whether a file in `.changeset` is a changeset (its README and configuration are not). */
export const isChangesetFile = (file: string): boolean => file.endsWith(".md") && file.toLowerCase() !== "readme.md";

const frontmatterPattern = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const entryPattern = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s:]+))\s*:\s*(\S+)\s*$/;

/** Reads a changeset file: its frontmatter must give `agx` a bump, and its body is the summary. */
export const parse = (file: string, text: string): Result.Result<Changeset, ChangesetError> => {
  const fail = (description: string) => Result.fail(new ChangesetError({ file, description }));
  const match = frontmatterPattern.exec(text.replace(/^\uFEFF/, ""));
  if (match === null) {
    return fail("starts with no `---` frontmatter");
  }
  const lines = (match[1] ?? "").split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length !== 1) {
    return fail(`names ${lines.length} packages; name only "${packageName}"`);
  }
  const entry = entryPattern.exec(lines[0] ?? "");
  const name = entry?.[1] ?? entry?.[2] ?? entry?.[3];
  if (entry === null || name !== packageName) {
    return fail(`names ${name === undefined ? "no package" : `"${name}"`}; name "${packageName}"`);
  }
  const bump = entry[4] ?? "";
  if (!isBump(bump)) {
    return fail(`gives "${bump}"; give patch, minor or major`);
  }
  const summary = (match[2] ?? "").trim();
  if (summary.length === 0) {
    return fail("has no summary under its frontmatter");
  }
  return Result.succeed({ name: file.replace(/\.md$/, ""), bump, summary });
};

/** A new changeset file's contents. */
export const render = (bump: Version.Bump, summary: string): string =>
  `---\n"${packageName}": ${bump}\n---\n\n${summary.trim()}\n`;

/** A file name for a new changeset: the summary's first words. */
export const fileName = (summary: string, taken: ReadonlyArray<string>): string => {
  const base =
    summary
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .slice(0, 6)
      .join("-") || "change";
  let name = base;
  for (let n = 2; taken.includes(`${name}.md`); n += 1) {
    name = `${base}-${n}`;
  }
  return `${name}.md`;
};

/** The bump the pending changesets add up to: the largest; none without changesets. */
export const releaseBump = (changesets: ReadonlyArray<Changeset>): Option.Option<Version.Bump> =>
  Arr.reduce(changesets, Option.none<Version.Bump>(), (bump, changeset) =>
    Option.some(
      Option.match(bump, { onNone: () => changeset.bump, onSome: (b) => Version.maxBump(b, changeset.bump) }),
    ),
  );

const sectionTitles: ReadonlyArray<readonly [Version.Bump, string]> = [
  ["major", "Major changes"],
  ["minor", "Minor changes"],
  ["patch", "Patch changes"],
];

export interface Entry {
  readonly version: Version.Semver;
  readonly previous: Version.Semver;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  /** `owner/name`, for links to the comparison and the pull requests. */
  readonly repository: string;
  readonly changesets: ReadonlyArray<Changeset>;
}

/** One release's `CHANGELOG.md` entry: its changesets by bump, each as a list item. */
export const renderEntry = ({ version, previous, date, repository, changesets }: Entry): string => {
  const url = `https://github.com/${repository}`;
  const heading = `## [${Version.format(version)}](${url}/compare/v${Version.format(previous)}...v${Version.format(version)}) (${date})`;
  const item = (changeset: Changeset) => {
    const [first = "", ...rest] = changeset.summary.split("\n");
    const link =
      changeset.pullRequest === undefined ? "" : ` ([#${changeset.pullRequest}](${url}/pull/${changeset.pullRequest}))`;
    return [`- ${first}${link}`, ...rest.map((line) => (line.length === 0 ? "" : `  ${line}`))].join("\n");
  };
  const sections = sectionTitles.flatMap(([bump, title]) => {
    const items = changesets.filter((changeset) => changeset.bump === bump);
    return items.length === 0 ? [] : [`### ${title}\n\n${items.map(item).join("\n")}`];
  });
  return [heading, ...sections].join("\n\n");
};

/** `changelog` with `entry` above its newest release's: before the first `## ` heading, or at the end. */
export const insertEntry = (changelog: string, entry: string): string => {
  const match = /^## /m.exec(changelog);
  if (match === null) {
    return `${changelog.trimEnd()}\n\n${entry}\n`;
  }
  return `${changelog.slice(0, match.index)}${entry}\n\n${changelog.slice(match.index)}`;
};

/** The body of a release's `CHANGELOG.md` entry, under its heading, up to the next release's; none if it has none. */
export const entryOf = (changelog: string, version: string): Option.Option<string> => {
  const lines = changelog.split("\n");
  const escaped = version.replaceAll(".", String.raw`\.`);
  const heading = new RegExp(`^## \\[?${escaped}\\]?(?:[ (]|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) {
    return Option.none();
  }
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return Option.some(
    lines
      .slice(start + 1, end === -1 ? undefined : end)
      .join("\n")
      .trim(),
  );
};

/** `package.json`'s text with its top-level `version` set, the rest of it as written. */
export const setPackageVersion = (packageJson: string, version: Version.Semver): Option.Option<string> => {
  const pattern = /^(\s{2}"version":\s*")[^"]*(")/m;
  return pattern.test(packageJson)
    ? Option.some(packageJson.replace(pattern, `$1${Version.format(version)}$2`))
    : Option.none();
};
