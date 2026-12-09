import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * Runners for the commands the release tool runs (Git, GoReleaser, Docker Buildx and skopeo): call sites build a
 * `ChildProcess.make(…)` and pipe it through one. A command that cannot start fails with the spawner's
 * `PlatformError`.
 */

/** A command exited with a status other than 0. */
export class ProcessExitError extends Schema.TaggedError<ProcessExitError>()("ProcessExitError", {
  executable: Schema.String,
  exitCode: Schema.Int,
  /** What the command wrote to standard error; absent when it went to this process's terminal. */
  stderr: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return `${this.executable} failed (exit code ${this.exitCode})`;
  }
}

const executableOf = (command: ChildProcess.Command) =>
  ChildProcess.isStandardCommand(command) ? command.command : "pipeline";

/** `command.pipe(exitOk)`: runs it to its end, failing unless it exits 0. */
export const exitOk = Effect.fn("Process.exitOk")(function* (command: ChildProcess.Command) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(command);
  if (exitCode !== 0) {
    return yield* new ProcessExitError({ executable: executableOf(command), exitCode });
  }
});

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

/**
 * `command.pipe(outputOk)`: its standard output, failing unless it exits 0, with what it wrote to standard error on
 * the failure. The command's `stdout` and `stderr` must be piped (`ChildProcess.make`'s default).
 */
export const outputOk = Effect.fn("Process.outputOk")(function* (command: ChildProcess.Command) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(command);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new ProcessExitError({ executable: executableOf(command), exitCode, stderr: stderr.trim() });
  }
  return stdout;
}, Effect.scoped);
