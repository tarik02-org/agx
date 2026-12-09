import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { Git, GitError, Protocol, authEnvironment, redact } from "./Git.ts";
import type { Auth, Options, RemoteRef, TreeEntry } from "./Git.ts";

const environment = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "echo",
  SSH_ASKPASS: "echo",
  GIT_SSH_COMMAND: "false",
  GCM_INTERACTIVE: "never",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C",
};

/**
 * All git gets of agx hub's own environment: finding programs, and reaching HTTPS servers through the host's CA bundle
 * and proxy. agx hub's environment holds the master key, the auth secret and the database credentials.
 */
const inherited = [
  "PATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "NIX_SSL_CERT_FILE",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

/**
 * `-c` settings for every command: bytes as committed (no line-ending or symlink conversion), and no transport but
 * `protocols`, for redirects and submodules too.
 */
const settingsFor = (protocols: ReadonlyArray<Protocol>) => [
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.symlinks=false",
  "-c",
  "protocol.allow=never",
  ...protocols.flatMap((protocol) => ["-c", `protocol.${protocol}.allow=always`]),
  "-c",
  "advice.detachedHead=false",
];

/** The transport a URL names, as git's `protocol.<name>.allow` calls it; null for the scp-like `host:path`. */
const protocolOf = (url: string): string | null =>
  /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase() ?? null;

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

export const makeGit = Effect.fn("makeGit")(function* (options: Options) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const protocols = options.protocols ?? ["https"];
  const settings = settingsFor(protocols);
  const passed = yield* Effect.forEach(inherited, (name) =>
    Effect.map(Config.option(Config.String(name)), (value) =>
      Option.match(value, { onNone: () => [], onSome: (found) => [[name, found] as const] }),
    ),
  );
  // An empty home, so git reads nothing of the host user's: `~/.gitconfig`, stored credentials, attributes.
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "agx-hub-git-home-" });
  const base = { ...Object.fromEntries(passed.flat()), ...environment, HOME: home };

  /** Fails unless git may fetch `url`; git would refuse it too, without saying why. */
  const allowed = (command: string, url: string) => {
    const protocol = protocolOf(url);
    return protocols.some((candidate) => candidate === protocol)
      ? Effect.void
      : Effect.fail(
          new GitError({
            command,
            reason: "Refused",
            description: `agx hub fetches repositories over ${protocols.join(", ")} only`,
          }),
        );
  };

  /** Runs `git args` in `cwd` and answers its stdout, failing with its stderr when it exits non-zero. */
  const run = (args: ReadonlyArray<string>, cwd?: string, auth?: Auth): Effect.Effect<string, GitError> => {
    const command = args[0] ?? "";
    const url = args.find((arg) => /^https?:\/\//i.test(arg)) ?? "";
    const env = { ...base, ...Object.fromEntries(authEnvironment(url, auth)) };
    return Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("git", [...settings, ...args], { cwd, env, extendEnv: false }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        if (exitCode !== 0) {
          return yield* new GitError({
            command,
            reason: "Exited",
            description: redact(stderr.trim().length === 0 ? `exit code ${exitCode}` : stderr.trim(), auth),
            exitCode,
          });
        }
        return stdout;
      }),
    ).pipe(
      Effect.catchTag("PlatformError", (cause) =>
        Effect.fail(new GitError({ command, reason: "Platform", description: redact(cause.message, auth), cause })),
      ),
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () =>
          Effect.fail(
            new GitError({
              command,
              reason: "TimedOut",
              description: `timed out after ${Duration.format(Duration.fromInputUnsafe(options.timeout))}`,
            }),
          ),
      }),
      Effect.withSpan("Git.run", { attributes: { command } }),
    );
  };

  const lsRemote = Effect.fn("Git.lsRemote")(function* (url: string, patterns: ReadonlyArray<string>, auth?: Auth) {
    yield* allowed("ls-remote", url);
    const output = yield* run(["ls-remote", "--", url, ...patterns], undefined, auth);
    return output
      .split("\n")
      .filter((line) => line.length > 0)
      .flatMap((line): Array<RemoteRef> => {
        const [commit, name] = line.split("\t");
        return commit === undefined || name === undefined ? [] : [{ commit, name }];
      });
  });

  const checkout = Effect.fn("Git.checkout")(function* (url: string, commit: string, auth?: Auth) {
    yield* allowed("fetch", url);
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "agx-hub-git-" })
      .pipe(
        Effect.mapError(
          (cause) => new GitError({ command: "init", reason: "Platform", description: cause.message, cause }),
        ),
      );
    const worktree = path.join(directory, "tree");
    // An empty template: no hooks or other files from the host's git installation.
    yield* run(["init", "--quiet", "--template=", worktree]);
    yield* run(["fetch", "--quiet", "--depth=1", "--no-tags", "--", url, commit], worktree, auth);
    yield* run(["checkout", "--quiet", "--detach", commit], worktree);
    const listing = yield* run(
      ["ls-tree", "-r", "-z", "--format=%(objectmode) %(objectsize) %(path)", commit],
      worktree,
    );
    const entries = listing
      .split("\0")
      .filter((entry) => entry.length > 0)
      .map((entry): TreeEntry => {
        const [, mode = "", size = "", file = ""] = /^(\S+) (\S+) ([\s\S]*)$/.exec(entry) ?? [];
        // A submodule's size is `-`: it is a commit, not a blob of this tree.
        return { mode, size: size === "-" ? 0 : Number(size), path: file };
      });
    return { directory: worktree, entries };
  });

  return Git.of({ lsRemote, checkout });
});

/**
 * `AGX_HUB_GIT_TIMEOUT` (default 2 minutes) bounds each command; `AGX_HUB_GIT_PROTOCOLS` (default `https`) lists the
 * transports allowed, for a local test server `https,http,file`.
 */
export const GitLive: Layer.Layer<
  Git,
  Config.ConfigError | PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> = Layer.unwrap(
  Effect.map(
    Config.all({
      timeout: Config.Duration("AGX_HUB_GIT_TIMEOUT").pipe(Config.withDefault(Duration.minutes(2))),
      protocols: Config.Array(Protocol, "AGX_HUB_GIT_PROTOCOLS").pipe(Config.withDefault(["https" as const])),
    }),
    (options) => Layer.effect(Git, makeGit(options)),
  ),
);
