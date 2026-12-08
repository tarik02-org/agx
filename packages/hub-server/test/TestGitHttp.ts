/**
 * A smart-HTTP Git server for tests: `git http-backend` behind a local HTTP server, serving the bare repositories
 * under the root a test sets, and refusing every request without the expected `Authorization` header. It records the
 * `Authorization` header of every request, so a test sees what `git` sent.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import type * as ServeError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class GitHttp extends Context.Service<
  GitHttp,
  {
    /** `http://127.0.0.1:<port>/git`; a repository `<root>/x.git` is at `<base>/x.git`. */
    readonly base: string;
    /** The directory whose bare repositories are served. */
    readonly root: Ref.Ref<string>;
    /** The `Authorization` header every request must carry; `null` serves without one. */
    readonly expected: Ref.Ref<string | null>;
    /** The `Authorization` header of each request, in order (`null` when it had none). */
    readonly seen: Ref.Ref<ReadonlyArray<string | null>>;
  }
>()("@agx-hub/server/test/TestGitHttp/GitHttp") {}

interface State {
  readonly root: Ref.Ref<string>;
  readonly expected: Ref.Ref<string | null>;
  readonly seen: Ref.Ref<ReadonlyArray<string | null>>;
}

export class GitHttpState extends Context.Service<GitHttpState, State>()(
  "@agx-hub/server/test/TestGitHttp/GitHttpState",
) {}

const separator = new TextEncoder().encode("\r\n\r\n");

/** The CGI answer: its headers (with `Status`) before the first blank line, then the body. */
const parseCgi = (output: Uint8Array) => {
  let split = -1;
  for (let index = 0; index + separator.length <= output.length; index += 1) {
    if (separator.every((byte, offset) => output[index + offset] === byte)) {
      split = index;
      break;
    }
  }
  const head = new TextDecoder().decode(split === -1 ? output : output.slice(0, split));
  const body = split === -1 ? new Uint8Array(0) : output.slice(split + separator.length);
  let status = 200;
  const headers: Record<string, string> = {};
  for (const line of head.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") {
        status = Number.parseInt(value, 10);
      } else {
        headers[name] = value;
      }
    }
  }
  return { status, headers, body };
};

const backend = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const state = yield* GitHttpState;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* router.add(
      "*",
      "/git/*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const authorization = Option.getOrNull(Headers.get(request.headers, "authorization"));
        yield* Ref.update(state.seen, (seen) => [...seen, authorization]);
        const expected = yield* Ref.get(state.expected);
        if (expected !== null && authorization !== expected) {
          return HttpServerResponse.text("authentication required", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="git"' },
          });
        }
        const url = new URL(request.url, "http://localhost");
        const body = new Uint8Array(yield* request.arrayBuffer);
        const header = (name: string) => Option.getOrElse(Headers.get(request.headers, name), () => "");
        const output = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make("git", ["http-backend"], {
                env: {
                  GIT_PROJECT_ROOT: yield* Ref.get(state.root),
                  GIT_HTTP_EXPORT_ALL: "1",
                  PATH_INFO: url.pathname.slice("/git".length),
                  QUERY_STRING: url.search.slice(1),
                  REQUEST_METHOD: request.method,
                  CONTENT_TYPE: header("content-type"),
                  CONTENT_LENGTH: String(body.length),
                  HTTP_CONTENT_ENCODING: header("content-encoding"),
                  GIT_PROTOCOL: header("git-protocol"),
                  REMOTE_ADDR: "127.0.0.1",
                },
                extendEnv: true,
                stdin: { stream: Stream.make(body) },
              }),
            );
            const [stdout] = yield* Effect.all(
              [
                Stream.runFold(
                  handle.stdout,
                  () => new Uint8Array(0),
                  (all, chunk) => {
                    const next = new Uint8Array(all.length + chunk.length);
                    next.set(all);
                    next.set(chunk, all.length);
                    return next;
                  },
                ),
                Stream.runDrain(handle.stderr),
                handle.exitCode,
              ],
              { concurrency: "unbounded" },
            );
            return stdout;
          }),
        ).pipe(Effect.orDie);
        const answer = parseCgi(output);
        return HttpServerResponse.uint8Array(answer.body, { status: answer.status, headers: answer.headers });
      }),
    );
  }),
);

const layerState = Layer.effect(
  GitHttpState,
  Effect.all({
    root: Ref.make(""),
    expected: Ref.make<string | null>(null),
    seen: Ref.make<ReadonlyArray<string | null>>([]),
  }),
);

/** The server on its own random port, with its state. Needs the platform's child processes. */
export const layer: Layer.Layer<
  GitHttp | GitHttpState,
  ServeError.ServeError,
  ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(
  GitHttp,
  Effect.gen(function* () {
    const state = yield* GitHttpState;
    const address = yield* HttpServer.addressFormattedWith((formatted) =>
      Effect.succeed(formatted.replace("0.0.0.0", "127.0.0.1")),
    );
    return GitHttp.of({ base: `${address}/git`, ...state });
  }),
).pipe(
  Layer.provide(HttpRouter.serve(backend)),
  Layer.provide(Layer.fresh(NodeHttpServer.layerTest)),
  Layer.provideMerge(layerState),
);
