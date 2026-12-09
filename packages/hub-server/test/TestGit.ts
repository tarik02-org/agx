import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Files to commit, by path. */
export type Tree = Readonly<Record<string, string>>;

const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main"];

/**
 * A bare repository (`skills.git` under `root`) in a temporary directory, with a working copy to commit to, for tests that import from Git
 * without the network. Removed with the scope.
 */
export const make = Effect.fn("TestGit.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "agx-hub-test-git-" });
  const bare = path.join(root, "skills.git");
  const work = path.join(root, "work");

  const git = (args: ReadonlyArray<string>, cwd = work) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("git", [...identity, ...args], {
            cwd,
            env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
            extendEnv: true,
          }),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        if (code !== 0) {
          return yield* Effect.die(`git ${args.join(" ")} failed: ${stderr}`);
        }
        return stdout.trim();
      }),
    ).pipe(Effect.orDie);

  yield* git(["init", "--quiet", "--bare", bare], root);
  yield* git(["init", "--quiet", work], root);

  /** Replaces the working copy with `tree` (`executables` marked so), commits it to `main` and pushes; answers the commit. */
  const commit = Effect.fn("TestGit.commit")(function* (tree: Tree, executables: ReadonlyArray<string> = []) {
    yield* git(["rm", "-r", "-q", "--ignore-unmatch", "."]);
    for (const [file, content] of Object.entries(tree)) {
      const target = path.join(work, ...file.split("/"));
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, content);
      if (executables.includes(file)) {
        yield* fs.chmod(target, 0o755);
      }
    }
    yield* git(["add", "-A"]);
    yield* git(["commit", "--quiet", "--allow-empty", "-m", "update"]);
    yield* git(["push", "--quiet", bare, "HEAD:refs/heads/main"]);
    return yield* git(["rev-parse", "HEAD"]);
  }, Effect.orDie);

  /** Tags the last commit (annotated when `message` is given) and pushes the tag. */
  const tag = Effect.fn("TestGit.tag")(function* (name: string, message?: string) {
    yield* git(message === undefined ? ["tag", name] : ["tag", "-a", name, "-m", message]);
    yield* git(["push", "--quiet", bare, `refs/tags/${name}`]);
  });

  return { url: `file://${bare}`, root, commit, tag };
});

/** A `SKILL.md` with the frontmatter the Agent Skills rules require. */
export const skillMd = (name: string, description: string, body = `# ${name}\n`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
