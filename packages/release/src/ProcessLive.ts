import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { Process, ProcessError } from "./Process.ts";
import type { Options } from "./Process.ts";

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

const spawn = (command: string, args: ReadonlyArray<string>, options: Options, inherit: boolean) =>
  ChildProcess.make(command, [...args], {
    env: options.env,
    extendEnv: true,
    stdin: options.stdin === undefined ? "ignore" : Stream.encodeText(Stream.make(options.stdin)),
    stdout: inherit ? "inherit" : "pipe",
    stderr: inherit ? "inherit" : "pipe",
  });

export const makeProcess = Effect.fn("makeProcess")(function* () {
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

export const ProcessLive = Layer.effect(Process, makeProcess());
