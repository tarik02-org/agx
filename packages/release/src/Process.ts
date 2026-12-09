import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A command could not start or exited with a status other than 0. */
export class ProcessError extends Schema.TaggedError<ProcessError>()("ProcessError", {
  command: Schema.String,
  exitCode: Schema.optional(Schema.Int),
  description: Schema.String,
}) {
  override get message(): string {
    const status = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    return `${this.command} failed${status}${this.description.length === 0 ? "" : `: ${this.description}`}`;
  }
}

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
