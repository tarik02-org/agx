import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Changesets from "./Changesets.ts";
import * as Git from "./Git.ts";
import * as GitHubGit from "./GitHubGit.ts";
import * as GitHubPulls from "./GitHubPulls.ts";
import * as Plan from "./Plan.ts";
import * as Repository from "./Repository.ts";
import * as Version from "./Version.ts";
import { CurrentRepository } from "./CurrentRepository.ts";

/**
 * The version pull request: one open pull request from `release/next` that turns the pending changesets into the next
 * version (`package.json`) and its `CHANGELOG.md` entry, and deletes them. Merging it makes the release
 * (`Plan.branch`). Kept up to date on every push to the default branch; closed when no changeset is pending.
 */

export const branchName = "release/next";

/** The pending changesets in the checkout's `.changeset`, by file name. */
export const pending = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* fs
    .readDirectory(Changesets.directory)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<ReadonlyArray<string>>([])));
  const changesets: Array<Changesets.Changeset> = [];
  for (const file of files.filter(Changesets.isChangesetFile).toSorted()) {
    const text = yield* fs.readFileString(`${Changesets.directory}/${file}`);
    changesets.push(yield* Effect.fromResult(Changesets.parse(file, text)));
  }
  return changesets;
});

/**
 * Commits `changes` on top of `base` and points `branch` at the commit, created or forced: one commit, whatever the
 * branch held before. Made through the API, the commit is the token's (a GitHub App's commits are verified).
 */
export const commitToBranch = Effect.fn("VersionPr.commitToBranch")(function* (
  repository: Repository.Repository,
  input: {
    readonly branch: string;
    readonly base: string;
    readonly message: string;
    readonly changes: ReadonlyArray<GitHubGit.FileChange>;
  },
) {
  const base = yield* GitHubGit.getCommit(repository, input.base);
  const tree = yield* GitHubGit.createTree(repository, base.tree.sha, input.changes);
  const commit = yield* GitHubGit.createCommit(repository, { message: input.message, tree, parents: [base.sha] });
  const ref = `heads/${input.branch}`;
  // A branch that is not there yet is made.
  yield* GitHubGit.updateRef(repository, ref, commit).pipe(
    Effect.catchTags({
      NotFound: () => GitHubGit.createRef(repository, ref, commit),
      Unprocessable: () => GitHubGit.createRef(repository, ref, commit),
    }),
  );
  return commit;
});

export interface Options {
  /** Show the pull request it would open or update, and change nothing. */
  readonly dryRun: boolean;
}

/** Opens, updates or closes the version pull request for the checkout of the default branch at `base`. */
export const sync = Effect.fn("VersionPr.sync")(function* (options: Options) {
  const repository = yield* CurrentRepository;
  const fs = yield* FileSystem.FileSystem;
  const base = yield* Git.resolve(".", "HEAD");
  const defaultBranch = "master";
  const open = yield* GitHubPulls.openFrom(repository, branchName);
  const changesets = yield* pending;
  const bump = Changesets.releaseBump(changesets);

  if (Option.isNone(bump)) {
    yield* Console.log("no pending changeset");
    if (Option.isSome(open) && !options.dryRun) {
      yield* GitHubPulls.update(repository, open.value.number, { state: "closed" });
      // A branch already gone is fine.
      yield* GitHubGit.deleteRef(repository, `heads/${branchName}`).pipe(
        Effect.catchTag("NotFound", () => Effect.void),
      );
      yield* Console.log(`closed #${open.value.number}`);
    }
    return;
  }

  const current = yield* Plan.projectVersion(".");
  const next = Version.bump(current, bump.value);
  // The pull request that added each changeset, for the changelog's links; a changeset committed straight to the
  // branch has none.
  const linked = yield* Effect.forEach(changesets, (changeset) =>
    GitHubGit.commitsTouching(repository, `${Changesets.directory}/${changeset.name}.md`, defaultBranch).pipe(
      // The oldest commit that touched it added it.
      Effect.map((shas) => Option.fromNullishOr(shas.at(-1))),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(Option.none<number>()),
          onSome: (sha) => GitHubPulls.ofCommit(repository, sha),
        }),
      ),
      Effect.map((pullRequest) => ({ ...changeset, pullRequest: Option.getOrUndefined(pullRequest) })),
    ),
  );
  const date = DateTime.formatIsoDateUtc(yield* DateTime.now);
  const entry = Changesets.renderEntry({
    version: next,
    previous: current,
    date,
    repository: Repository.fullName(repository),
    changesets: linked,
  });
  const changelog = Changesets.insertEntry(yield* fs.readFileString("CHANGELOG.md"), entry);
  const packageJson = yield* Effect.fromOption(
    Changesets.setPackageVersion(yield* fs.readFileString("package.json"), next),
    () => new Plan.ProjectVersionError({ path: "package.json", reason: Plan.NoVersion.make({}) }),
  );

  const version = Version.format(next);
  const title = `chore: release ${version}`;
  const body = [
    `Merging this releases ${version}: the agx binaries and the agx hub image, built from the merge commit and tagged \`v${version}\`.`,
    "",
    `It raises the version from ${Version.format(current)}, writes the changelog entry below and deletes the changesets it lists. Pushes to \`${defaultBranch}\` keep it up to date.`,
    "",
    "---",
    "",
    entry,
  ].join("\n");

  if (options.dryRun) {
    yield* Console.log(`would ${Option.isSome(open) ? `update #${open.value.number}` : "open"}: ${title}\n\n${body}`);
    return;
  }
  yield* commitToBranch(repository, {
    branch: branchName,
    base,
    message: title,
    changes: [
      { path: "package.json", content: packageJson },
      { path: "CHANGELOG.md", content: changelog },
      ...changesets.map((changeset) => ({ path: `${Changesets.directory}/${changeset.name}.md`, content: null })),
    ],
  });
  const pull = Option.isSome(open)
    ? yield* GitHubPulls.update(repository, open.value.number, { title, body })
    : yield* GitHubPulls.create(repository, { head: branchName, base: defaultBranch, title, body });
  yield* Console.log(`${Option.isSome(open) ? "updated" : "opened"} #${pull.number}: ${title}`);
});
