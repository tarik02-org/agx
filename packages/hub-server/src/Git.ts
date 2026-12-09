import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

/**
 * A `git` command failed: its URL's transport is not allowed (`Refused`), it could not start or its temporary directory
 * could not be made (`Platform`, with the platform's error as `cause`), it exited non-zero (`Exited`), or it ran out of
 * time (`TimedOut`). Callers do not tell them apart; `description` is what to show a user.
 */
export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  command: Schema.String,
  reason: Schema.Literals(["Refused", "Platform", "Exited", "TimedOut"]),
  /** What `git` wrote to stderr (redacted of the auth headers), or why it did not run. */
  description: Schema.String,
  exitCode: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.instanceOf(PlatformError.PlatformError)),
}) {
  override get message(): string {
    return this.exitCode === undefined
      ? `git ${this.command} failed (${this.reason})`
      : `git ${this.command} exited with code ${this.exitCode}`;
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
