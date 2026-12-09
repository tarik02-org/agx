/**
 * Two fake upstream MCP servers with prompts, resources and change notifications, mounted beside agx hub:
 *
 * - `/up/gamma/mcp`: tools `report` (sends progress and a log message), `hang` (runs until cancelled) and, once
 *   `extraTool` is set, `extra`; prompt `summarize`; resources `notes://today` and template `notes://{day}`;
 * - `/up/delta/mcp`: tool `ping`; prompt `summarize` (the same name as gamma's); resource `notes://today` (the same
 *   URI as gamma's).
 *
 * `FakeEvents` lets a test change gamma's tools, announce changes from either server, and see which `hang` calls
 * started and which were cancelled.
 */
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import { makeMcpServer, makeNotifier } from "@agx-hub/mcp/McpServerLive";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import type * as ServeError from "effect/http/HttpServerError";

export class FakeEvents extends Context.Service<
  FakeEvents,
  {
    readonly gamma: McpServer.Notifier;
    readonly delta: McpServer.Notifier;
    /** Whether gamma lists `extra`. */
    readonly extraTool: Ref.Ref<boolean>;
    readonly started: Queue.Queue<string>;
    readonly cancelled: Queue.Queue<string>;
  }
>()("@agx-hub/server/test/FakeEvents") {}

export const layerState = Layer.effect(
  FakeEvents,
  Effect.all({
    gamma: makeNotifier(),
    delta: makeNotifier(),
    extraTool: Ref.make(false),
    started: Queue.unbounded<string>(),
    cancelled: Queue.unbounded<string>(),
  }),
);

const report = McpServer.tool({
  name: "report",
  description: "Reports progress twice and logs a line",
  parameters: Schema.Struct({}),
  handler: (_, call) =>
    Effect.gen(function* () {
      yield* call.progress({ progress: 1, total: 2, message: "first half" });
      yield* call.log({ level: "info", logger: "gamma", data: "halfway there" });
      yield* call.progress({ progress: 2, total: 2 });
      return { content: [McpSchema.text("reported")] };
    }),
});

const hang = McpServer.tool({
  name: "hang",
  description: "Runs until it is cancelled",
  parameters: Schema.Struct({ id: Schema.String }),
  handler: ({ id }) =>
    Effect.gen(function* () {
      const fake = yield* FakeEvents;
      yield* Queue.offer(fake.started, id);
      return yield* Effect.never;
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const fake = yield* FakeEvents;
          yield* Queue.offer(fake.cancelled, id);
        }),
      ),
    ),
});

const extra = McpServer.tool({
  name: "extra",
  description: "Appears when the test asks for it",
  parameters: Schema.Struct({}),
  handler: () => Effect.succeed({ content: [McpSchema.text("extra")] }),
});

const ping = McpServer.tool({
  name: "ping",
  parameters: Schema.Struct({}),
  handler: () => Effect.succeed({ content: [McpSchema.text("pong")] }),
});

const summarize = (server: string): McpServer.Prompts<never> => ({
  list: Effect.succeed([
    {
      name: "summarize",
      description: `Summarizes a topic (${server})`,
      arguments: [{ name: "topic", required: true }],
    },
  ]),
  get: (name, args) =>
    name !== "summarize"
      ? Effect.succeedNone
      : Effect.succeedSome({
          messages: [{ role: "user", content: McpSchema.text(`${server}: summarize ${args["topic"] ?? "?"}`) }],
        }),
  complete: (name, argument) =>
    Effect.succeed(
      name === "summarize" && argument.name === "topic"
        ? Option.some({ values: ["mcp", "mail", "maps"].filter((value) => value.startsWith(argument.value)) })
        : Option.none(),
    ),
});

const notes = (server: string, withTemplate: boolean): McpServer.Resources<never> => ({
  list: Effect.succeed([{ uri: "notes://today", name: "today", mimeType: "text/plain" }]),
  templates: Effect.succeed(withTemplate ? [{ uriTemplate: "notes://{day}", name: "day" }] : []),
  read: (uri) =>
    uri.startsWith("notes://")
      ? Effect.succeedSome([{ uri, mimeType: "text/plain", text: `${server} notes for ${uri.slice(8)}` }])
      : Effect.fail(McpError.invalidParams(`No resource ${uri}`)),
});

const gamma = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fake = yield* FakeEvents;
    const server = yield* makeMcpServer({ name: "gamma", version: "1.0.0" });
    yield* router.add(
      "*",
      "/up/gamma/mcp",
      Effect.gen(function* () {
        const withExtra = yield* Ref.get(fake.extraTool);
        return yield* server.serve({
          tools: withExtra ? [report, hang, extra] : [report, hang],
          prompts: [summarize("gamma")],
          resources: [notes("gamma", true)],
          notifier: fake.gamma,
          clientKey: "fake",
        });
      }),
    );
  }),
);

const delta = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fake = yield* FakeEvents;
    const server = yield* makeMcpServer({ name: "delta", version: "1.0.0" });
    yield* router.add(
      "*",
      "/up/delta/mcp",
      server.serve({
        tools: [ping],
        prompts: [summarize("delta")],
        resources: [notes("delta", false)],
        notifier: fake.delta,
        clientKey: "fake",
      }),
    );
  }),
);

/** Where the fake servers listen, e.g. `http://127.0.0.1:41234`. */
export class FakeOrigin extends Context.Service<FakeOrigin, string>()("@agx-hub/server/test/FakeEvents/FakeOrigin") {}

/**
 * The fake servers on their own HTTP server, with their state. Their own server, not agx hub's: agx hub's pooled
 * connections to them must close before they shut down, which they do when agx hub's layer depends on this one.
 */
export const layer: Layer.Layer<FakeEvents | FakeOrigin, ServeError.ServeError> = Layer.effect(
  FakeOrigin,
  HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1"))),
).pipe(
  Layer.provide(HttpRouter.serve(Layer.mergeAll(gamma, delta))),
  // Fresh: `layerTest` is memoized, and agx hub's server is built from the same layer.
  Layer.provide(Layer.fresh(NodeHttpServer.layerTest)),
  Layer.provideMerge(layerState),
);
