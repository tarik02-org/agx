// @effect-diagnostics unstableApiUsage:off
// `SemVer` and `SemVerRange` are marked unstable; they are Effect's own semver support, which the `semver` update
// policy needs, and the tests here pin the behaviour agx hub relies on.
/**
 * The pure parts of importing skills: which commit a source's policy resolves to, which directories of a tree are
 * skills, and the tree manifest of a skill version. `SkillSources` runs `git` and stores what these decide.
 */
import { Skill } from "@agx-hub/domain";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SemVer from "effect/SemVer";
import * as SemVerRange from "effect/SemVerRange";
import type * as Git from "./Git.ts";

// Refs

/** The commit a source should be on, and the branch or tag it came from (the commit itself for a bare hash). */
export interface Target {
  readonly commit: string;
  readonly resolvedRef: string;
}

const isCommitSha = Schema.is(Skill.CommitSha);

const peeledSuffix = "^{}";

/** What `git ls-remote` should list to resolve `ref` under `policy`; `None` when no lookup is needed. */
export const remotePatterns = (policy: Skill.UpdatePolicy, ref: string): Option.Option<ReadonlyArray<string>> => {
  switch (policy) {
    case "pinned":
      // `ls-remote` lists a peeled tag (`^{}`) only when a pattern names it
      return isCommitSha(ref) ? Option.none() : Option.some([ref, `${ref}${peeledSuffix}`]);
    case "branch":
      return Option.some([`refs/heads/${ref}`]);
    case "semver":
      return Option.some(["refs/tags/*"]);
  }
};

/** Tag names with their commits: an annotated tag's peeled commit (`^{}`) wins over the tag object. */
const tagCommits = (refs: ReadonlyArray<Git.RemoteRef>): ReadonlyMap<string, string> => {
  const tags = new Map<string, string>();
  for (const { commit, name } of refs) {
    if (!name.startsWith("refs/tags/")) {
      continue;
    }
    const peeled = name.endsWith(peeledSuffix);
    const tag = name.slice("refs/tags/".length, peeled ? -peeledSuffix.length : undefined);
    if (peeled || !tags.has(tag)) {
      tags.set(tag, commit);
    }
  }
  return tags;
};

/** The version a tag names: `1.2.3` or `v1.2.3`; `None` for other tags. */
const versionOfTag = (tag: string): Option.Option<SemVer.SemVer> =>
  Result.getSuccess(SemVer.parse(tag.startsWith("v") ? tag.slice(1) : tag));

/** The highest tag the range matches, with its commit. */
export const resolveSemver = (range: string, refs: ReadonlyArray<Git.RemoteRef>): Result.Result<Target, string> => {
  const parsed = SemVerRange.parse(range);
  if (Result.isFailure(parsed)) {
    return Result.fail(`"${range}" is not a semver range`);
  }
  const versions = new Map<
    string,
    { readonly version: SemVer.SemVer; readonly tag: string; readonly commit: string }
  >();
  for (const [tag, commit] of tagCommits(refs)) {
    const version = versionOfTag(tag);
    if (Option.isSome(version)) {
      const key = SemVer.format(version.value);
      // `v1.0.0` and `1.0.0` both: the first listed wins, which `ls-remote` sorts by name
      if (!versions.has(key)) {
        versions.set(key, { version: version.value, tag, commit });
      }
    }
  }
  const best = SemVerRange.maxSatisfying(
    parsed.success,
    [...versions.values()].map((entry) => entry.version),
  );
  if (Option.isNone(best)) {
    return Result.fail(`No tag matches ${range}`);
  }
  const found = versions.get(SemVer.format(best.value));
  return found === undefined
    ? Result.fail(`No tag matches ${range}`)
    : Result.succeed({ commit: found.commit, resolvedRef: `refs/tags/${found.tag}` });
};

/** The commit `ref` names under `policy`, given what `ls-remote` listed for `remotePatterns`. */
export const resolveTarget = (
  policy: Skill.UpdatePolicy,
  ref: string,
  refs: ReadonlyArray<Git.RemoteRef>,
): Result.Result<Target, string> => {
  const named = (name: string) => refs.find((entry) => entry.name === name);
  switch (policy) {
    case "pinned": {
      if (isCommitSha(ref)) {
        return Result.succeed({ commit: ref, resolvedRef: ref });
      }
      const tag = tagCommits(refs).get(ref);
      if (tag !== undefined) {
        return Result.succeed({ commit: tag, resolvedRef: `refs/tags/${ref}` });
      }
      const found = named(`refs/heads/${ref}`) ?? named(ref);
      return found === undefined
        ? Result.fail(`No branch, tag or ref ${ref}`)
        : Result.succeed({ commit: found.commit, resolvedRef: found.name });
    }
    case "branch": {
      const found = named(`refs/heads/${ref}`);
      return found === undefined
        ? Result.fail(`No branch ${ref}`)
        : Result.succeed({ commit: found.commit, resolvedRef: found.name });
    }
    case "semver":
      return resolveSemver(ref, refs);
  }
};

// Discovery

/** What a skill may hold at most; the Skills extension asks servers to stay within it. */
export const limits = { files: 512, bytes: 16 * 1024 * 1024 } as const;

/** A file of a skill as found in the tree; `path` is relative to the skill's directory. */
export interface FoundFile {
  readonly path: string;
  /** Relative to the repository root. */
  readonly treePath: string;
  readonly executable: boolean;
}

/** A directory with a `SKILL.md`, and every file under it that belongs to no deeper skill. */
export interface FoundSkill {
  readonly name: string;
  /** The skill's directory relative to the repository root (`""` for the root). */
  readonly directory: string;
  readonly files: ReadonlyArray<FoundFile>;
}

export interface Discovery {
  readonly skills: ReadonlyArray<FoundSkill>;
  readonly problems: ReadonlyArray<Skill.ImportProblem>;
}

const regularModes = new Set(["100644", "100755"]);

const dirname = (path: string) => {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
};

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const within = (directory: string, path: string) => directory === "" || path.startsWith(`${directory}/`);

const relative = (directory: string, path: string) => (directory === "" ? path : path.slice(directory.length + 1));

/** The repository's name from its URL: `skills` for `https://github.com/org/skills.git`. */
export const repositoryName = (url: string): string =>
  basename(url.replace(/[/:]+$/, "").replace(/\.git$/, "")).replace(/^.*:/, "");

/**
 * The skills under `subpath` of a tree: every directory with a `SKILL.md` is one, named after the directory (the
 * subpath's or the repository's name for a `SKILL.md` at the top). A file belongs to the deepest skill around it.
 * Hidden files and directories (a segment starting with `.`) are skipped, as the SDK's own catalogs skip them.
 *
 * A skill is left out, with a problem, when it holds a symlink or submodule, exceeds `limits`, or has the name of a
 * skill found before it (directories are visited in path order).
 */
export const discover = (entries: ReadonlyArray<Git.TreeEntry>, subpath: string, repository: string): Discovery => {
  const visible = entries.filter(
    (entry) =>
      within(subpath, entry.path) &&
      !relative(subpath, entry.path)
        .split("/")
        .some((segment) => segment.startsWith(".")),
  );
  // every visible path is under the subpath, so so is the directory of every `SKILL.md`
  const directories = visible
    .flatMap((entry) =>
      basename(entry.path) === "SKILL.md" && regularModes.has(entry.mode) ? [dirname(entry.path)] : [],
    )
    .toSorted();
  // Each entry goes to the deepest skill directory among its ancestors, found by walking up its path once.
  const isSkill = new Set(directories);
  const owned = new Map<string, Array<Git.TreeEntry>>();
  for (const entry of visible) {
    let directory = dirname(entry.path);
    while (!isSkill.has(directory) && directory !== "") {
      directory = dirname(directory);
    }
    if (isSkill.has(directory)) {
      owned.set(directory, [...(owned.get(directory) ?? []), entry]);
    }
  }

  const problems: Array<Skill.ImportProblem> = [];
  const skills: Array<FoundSkill> = [];
  const names = new Set<string>();
  for (const directory of directories) {
    const name = directory === "" ? repository : basename(directory);
    const mine = owned.get(directory) ?? [];
    const special = mine.find((entry) => !regularModes.has(entry.mode));
    if (special !== undefined) {
      problems.push({
        path: special.path,
        message: `${special.mode === "120000" ? "Symlinks" : "Submodules"} are not supported; skill ${name} skipped`,
      });
      continue;
    }
    if (mine.length > limits.files) {
      problems.push({ path: directory, message: `More than ${limits.files} files; skill ${name} skipped` });
      continue;
    }
    // Sizes from the tree listing, so an oversized skill is refused before any of its files is read.
    if (mine.reduce((total, entry) => total + entry.size, 0) > limits.bytes) {
      problems.push({ path: directory, message: `More than 16 MiB; skill ${name} skipped` });
      continue;
    }
    if (names.has(name)) {
      problems.push({ path: directory, message: `Another skill is named ${name}; skipped` });
      continue;
    }
    names.add(name);
    skills.push({
      name,
      directory,
      files: mine.map((entry) => ({
        path: relative(directory, entry.path),
        treePath: entry.path,
        executable: entry.mode === "100755",
      })),
    });
  }
  return { skills, problems };
};

// Manifests

/**
 * The tree manifest of a skill version: its files sorted by path (code-unit order), each with the SHA-256 of its
 * bytes, size and executable flag. Encoded as JSON with a fixed key order, so equal trees give byte-equal manifests and
 * so the same hash.
 */
export const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  files: Schema.Array(Skill.ManifestFile),
});
export interface Manifest extends Schema.Schema.Type<typeof Manifest> {}

export const ManifestJson = Schema.fromJsonString(Manifest);

/** The manifest of `files`, in its canonical order. */
export const manifestOf = (files: ReadonlyArray<Skill.ManifestFile>): Manifest => ({
  version: 1,
  files: files
    .map((file) => ({ path: file.path, hash: file.hash, size: file.size, executable: file.executable }))
    .toSorted(Order.mapInput(Order.String, (file) => file.path)),
});
