import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Process from "./Process.ts";
import * as Version from "./Version.ts";

/** What a release run asks the checkout's Git about the history of the commit it builds; `directory` is the checkout. */

const git = (directory: string, args: ReadonlyArray<string>) =>
  ChildProcess.make("git", ["-C", directory, ...args], { stdin: "ignore" }).pipe(
    Process.outputOk,
    Effect.map((output) => output.trim()),
  );

/** The commit `ref` names. */
export const resolve = (directory: string, ref: string) => git(directory, ["rev-parse", "--verify", `${ref}^{commit}`]);

/** The commit's abbreviation, as `git rev-parse --short` makes it: 7 characters, more where they would be ambiguous. */
export const shortSha = (directory: string, ref: string) => git(directory, ["rev-parse", "--short", ref]);

/** The newest stable release tag reachable from `ref` (`v1.2.3`, no prerelease), if any. */
export const lastRelease = Effect.fn("Git.lastRelease")(function* (directory: string, ref: string) {
  const tag = yield* git(directory, [
    "describe",
    "--tags",
    "--abbrev=0",
    "--match",
    "v[0-9]*.[0-9]*.[0-9]*",
    "--exclude",
    "*-*",
    ref,
  ]).pipe(
    Effect.asSome,
    // `git describe` fails when no tag matches.
    Effect.catchTag("ProcessExitError", () => Effect.succeedNone),
  );
  return Option.flatMap(tag, (each) => Option.map(Version.fromTag(each), (version) => ({ tag: each, version })));
});

/** How many commits `ref` has since `since`, or in all if none. */
export const commitsSince = (directory: string, ref: string, since: Option.Option<string>) =>
  git(directory, [
    "rev-list",
    "--count",
    Option.match(since, { onNone: () => ref, onSome: (tag) => `${tag}..${ref}` }),
  ]).pipe(Effect.map(Number));

/** Whether a tag exists in the checkout. */
export const hasTag = (directory: string, tag: string) =>
  git(directory, ["tag", "--list", tag]).pipe(Effect.map((output) => output.split("\n").includes(tag)));
