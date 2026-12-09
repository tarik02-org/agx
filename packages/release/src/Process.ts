import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

/** A command could not be started, or its output or exit status could not be read. */
export class ProcessSpawnError extends Schema.TaggedError<ProcessSpawnError>()("ProcessSpawnError", {
  command: Schema.String,
  cause: Schema.instanceOf(PlatformError.PlatformError),
}) {
  override get message(): string {
    return `${this.command} could not run`;
  }
}

/** A command exited with a status other than 0. */
export class ProcessExitError extends Schema.TaggedError<ProcessExitError>()("ProcessExitError", {
  command: Schema.String,
  exitCode: Schema.Int,
  /** What the command wrote to standard error; absent when it went to this process's terminal. */
  stderr: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return `${this.command} failed (exit code ${this.exitCode})`;
  }
}

export type ProcessError = ProcessSpawnError | ProcessExitError;

export interface Options {
  /** Variables added to the inherited environment. */
  readonly env?: Record<string, string> | undefined;
  /** Written to the command's standard input. */
  readonly stdin?: string | undefined;
}

/** The commands the release tool runs: Git, GoReleaser, Docker Buildx and skopeo. */
export class Process extends Context.Service<
  Process,
  {
    /** Runs a command and succeeds with its standard output. */
    readonly output: (
      command: string,
      args: ReadonlyArray<string>,
      options?: Options,
    ) => Effect.Effect<string, ProcessError>;
    /** Runs a command with its output on this process's terminal, for builds worth watching. */
    readonly run: (
      command: string,
      args: ReadonlyArray<string>,
      options?: Options,
    ) => Effect.Effect<void, ProcessError>;
  }
>()("agx-release/Process") {}
