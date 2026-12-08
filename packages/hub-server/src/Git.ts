import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** A `git` command failed: it could not start, exited non-zero, or ran out of time. */
export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  command: Schema.String,
  /** What `git` wrote to stderr, or why it did not run. */
  description: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `git ${this.command} failed: ${this.description}`;
  }
}

/** One ref `git ls-remote` reported; `name` is the full ref, with `^{}` for the commit an annotated tag points at. */
export interface RemoteRef {
  readonly commit: string;
  readonly name: string;
}

/** One blob of a commit's tree. Symlinks and submodules are reported too (by `mode`) so callers can refuse them. */
export interface TreeEntry {
  /** `100644`, `100755`, `120000` (symlink) or `160000` (submodule). */
  readonly mode: string;
  /** `/`-separated, relative to the repository root. */
  readonly path: string;
  /** In bytes; 0 for a submodule, which has none in this tree. */
  readonly size: number;
}

/** A commit checked out in a temporary directory that lives as long as the scope. */
export interface Checkout {
  readonly directory: string;
  readonly entries: ReadonlyArray<TreeEntry>;
}

/**
 * How to authenticate to a private repository over HTTP(S): headers sent with every request to the repository's
 * origin. `GitCredentials` builds them from a shared credential.
 */
export interface Auth {
  readonly headers: ReadonlyArray<readonly [name: string, value: string]>;
}

/**
 * Reads remote Git repositories with the `git` CLI. Every command runs non-interactively (no credential prompts),
 * without the user's hook templates, and under a timeout.
 *
 * An `Auth` reaches `git` as `http.<origin>/.extraHeader` settings in the `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>`
 * / `GIT_CONFIG_VALUE_<n>` environment variables (git 2.31 and later), never in the arguments: a process's arguments
 * are readable by every user of the host (`ps`, `/proc/<pid>/cmdline`), its environment only by its own user, and
 * unlike a config file in a temporary directory nothing is written to disk that a crash could leave behind. The key is
 * scoped to the repository's origin, so git sends the headers to that origin only. What `git` writes to stderr is
 * redacted of the header values before it becomes a `GitError` (and so a log line or API answer).
 */
export class Git extends Context.Service<
  Git,
  {
    /** The refs of `url` matching `patterns` (all refs when empty). */
    readonly lsRemote: (
      url: string,
      patterns: ReadonlyArray<string>,
      auth?: Auth,
    ) => Effect.Effect<ReadonlyArray<RemoteRef>, GitError>;
    /** Fetches exactly `commit` (depth 1) and checks it out in a temporary directory removed with the scope. */
    readonly checkout: (url: string, commit: string, auth?: Auth) => Effect.Effect<Checkout, GitError, Scope.Scope>;
  }
>()("@agx-hub/server/Git") {}

/** A transport agx hub may fetch repositories over. */
export const Protocol = Schema.Literals(["https", "http", "file"]);
export type Protocol = typeof Protocol.Type;

export interface Options {
  /** How long one command may run. */
  readonly timeout: Duration.Input;
  /**
   * The transports git may use, `https` when absent. Members name the repositories, so `file` would read the host's
   * own repositories and `ssh` use its keys; `http` and `file` are for local test servers only.
   */
  readonly protocols?: ReadonlyArray<Protocol>;
}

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

/**
 * The environment variables that hand `auth` to git for `url`'s origin; none without auth or for a URL that is not
 * HTTP(S).
 */
export const authEnvironment = (url: string, auth: Auth | undefined): ReadonlyArray<readonly [string, string]> => {
  if (auth === undefined || auth.headers.length === 0 || !/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    return [];
  }
  const origin = new URL(url).origin;
  return [
    ["GIT_CONFIG_COUNT", String(auth.headers.length)],
    ...auth.headers.flatMap(([name, value], index): ReadonlyArray<readonly [string, string]> => [
      [`GIT_CONFIG_KEY_${index}`, `http.${origin}/.extraHeader`],
      [`GIT_CONFIG_VALUE_${index}`, `${name}: ${value}`],
    ]),
  ];
};

/** `text` with every header value of `auth` (and each of its whitespace-separated parts, a token after `Basic`) blanked. */
export const redact = (text: string, auth: Auth | undefined): string => {
  const secrets = (auth?.headers ?? [])
    .flatMap(([, value]) => [value, ...value.split(/\s+/)])
    .filter((secret) => secret.length >= 4)
    .toSorted((a, b) => b.length - a.length);
  return secrets.reduce((redacted, secret) => redacted.replaceAll(secret, "[redacted]"), text);
};

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

export const make = Effect.fn("Git.make")(function* (options: Options) {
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
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "agx-hub-git-home-" }).pipe(Effect.orDie);
  const base = { ...Object.fromEntries(passed.flat()), ...environment, HOME: home };

  /** Fails unless git may fetch `url`; git would refuse it too, without saying why. */
  const allowed = (command: string, url: string) => {
    const protocol = protocolOf(url);
    return protocols.some((candidate) => candidate === protocol)
      ? Effect.void
      : Effect.fail(
          new GitError({ command, description: `agx hub fetches repositories over ${protocols.join(", ")} only` }),
        );
  };

  /** Runs `git args` in `cwd` and answers its stdout, failing with its stderr when it exits non-zero. */
  const run = (args: ReadonlyArray<string>, cwd?: string, auth?: Auth): Effect.Effect<string, GitError> => {
    const command = args[0] ?? "";
    const fail = (description: string, cause?: unknown) =>
      new GitError({ command, description: redact(description, auth), cause });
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
          return yield* fail(stderr.trim().length === 0 ? `exit code ${exitCode}` : stderr.trim());
        }
        return stdout;
      }),
    ).pipe(
      Effect.catchTag("PlatformError", (error) => Effect.fail(fail(error.message, error))),
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () =>
          Effect.fail(fail(`timed out after ${Duration.format(Duration.fromInputUnsafe(options.timeout))}`)),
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
      .pipe(Effect.mapError((error) => new GitError({ command: "init", description: error.message, cause: error })));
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

export const layer = (
  options: Options,
): Layer.Layer<Git, Config.ConfigError, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Git, make(options));

/**
 * `AGX_HUB_GIT_TIMEOUT` (default 2 minutes) bounds each command; `AGX_HUB_GIT_PROTOCOLS` (default `https`) lists the
 * transports allowed, for a local test server `https,http,file`.
 */
export const layerConfig: Layer.Layer<
  Git,
  Config.ConfigError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> = Layer.unwrap(
  Effect.map(
    Config.all({
      timeout: Config.Duration("AGX_HUB_GIT_TIMEOUT").pipe(Config.withDefault(Duration.minutes(2))),
      protocols: Config.Array(Protocol, "AGX_HUB_GIT_PROTOCOLS").pipe(Config.withDefault(["https" as const])),
    }),
    layer,
  ),
);
