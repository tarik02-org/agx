import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

const spawn = (command: string, args: ReadonlyArray<string>, options: Options, inherit: boolean) =>
  ChildProcess.make(command, [...args], {
    env: options.env,
    extendEnv: true,
    stdin: options.stdin === undefined ? "ignore" : Stream.encodeText(Stream.make(options.stdin)),
    stdout: inherit ? "inherit" : "pipe",
    stderr: inherit ? "inherit" : "pipe",
  });

export const make = Effect.fn("Process.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const output = (command: string, args: ReadonlyArray<string>, options: Options = {}) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(spawn(command, args, options, false));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        if (exitCode !== 0) {
          return yield* new ProcessError({ command, exitCode, description: stderr.trim() });
        }
        return stdout;
      }),
    ).pipe(
      Effect.catchTag("PlatformError", (error) =>
        Effect.fail(new ProcessError({ command, description: error.message })),
      ),
      Effect.withSpan("Process.output", { attributes: { command } }),
    );

  const run = (command: string, args: ReadonlyArray<string>, options: Options = {}) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(spawn(command, args, options, true));
        const exitCode = yield* handle.exitCode;
        if (exitCode !== 0) {
          return yield* new ProcessError({ command, exitCode, description: "" });
        }
      }),
    ).pipe(
      Effect.catchTag("PlatformError", (error) =>
        Effect.fail(new ProcessError({ command, description: error.message })),
      ),
      Effect.withSpan("Process.run", { attributes: { command } }),
    );

  return Process.of({ output, run });
});

export const layer = Layer.effect(Process, make());

/** A command a `layerTest` process saw. */
export interface Call {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: Options;
}

/**
 * Records every command in `calls` and answers `output` from `answer` (by the command line, `git rev-parse HEAD`);
 * a command it has no answer for fails.
 */
export const layerTest = (calls: Array<Call>, answer: (line: string) => string | undefined = () => undefined) => {
  const record = (command: string, args: ReadonlyArray<string>, options: Options = {}) => {
    calls.push({ command, args, options });
    return [command, ...args].join(" ");
  };
  return Layer.succeed(
    Process,
    Process.of({
      output: (command, args, options) =>
        Effect.suspend(() => {
          const reply = answer(record(command, args, options));
          return reply === undefined
            ? Effect.fail(new ProcessError({ command, exitCode: 1, description: "no answer in the test" }))
            : Effect.succeed(reply);
        }),
      run: (command, args, options) =>
        Effect.sync(() => {
          record(command, args, options);
        }),
    }),
  );
};
