import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpHeaders from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { McpClient, McpError, McpSchema, McpServer } from "../src/index.ts";
import { makeMcpClient } from "../src/McpClientLive.ts";
import { McpHttpLive } from "../src/McpHttpLive.ts";
import { McpServerLive } from "../src/McpServerLive.ts";
import * as TestRoute from "./TestRoute.ts";

/**
 * What the server side of these tests records: calls that started, calls that were interrupted, open listeners, and
 * the keys of cancellations for calls that did not run here (`Definition.onCancel`).
 */
class Probe extends Context.Service<
  Probe,
  {
    readonly started: Queue.Queue<string>;
    readonly interrupted: Queue.Queue<string>;
    readonly listening: Ref.Ref<number>;
    readonly forwarded: Queue.Queue<string>;
    readonly release: Queue.Queue<void>;
  }
>()("@agx-hub/mcp/test/McpEvents.test/Probe") {}

const layerProbe = Layer.effect(
  Probe,
  Effect.all({
    started: Queue.unbounded<string>(),
    interrupted: Queue.unbounded<string>(),
    listening: Ref.make(0),
    forwarded: Queue.unbounded<string>(),
    release: Queue.unbounded<void>(),
  }),
);

const slow = McpServer.tool({
  name: "slow",
  parameters: Schema.Struct({}),
  handler: (_, call) =>
    Effect.gen(function* () {
      yield* call.progress({ progress: 1, total: 2, message: "half way" });
      yield* call.log({ level: "info", data: "working" });
      yield* call.progress({ progress: 2, total: 2 });
      return { content: [McpSchema.text(call.wantsProgress ? "with progress" : "without progress")] };
    }),
});

const hang = McpServer.tool({
  name: "hang",
  parameters: Schema.Struct({ id: Schema.String }),
  handler: ({ id }) =>
    Effect.gen(function* () {
      const probe = yield* Probe;
      yield* Queue.offer(probe.started, id);
      return yield* Effect.never;
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const probe = yield* Probe;
          yield* Queue.offer(probe.interrupted, id);
        }),
      ),
    ),
});

/**
 * Logs, reports itself started and waits for `release`, then logs again, so calls of it overlap: each log message
 * names the call's `id`.
 */
const chatty = McpServer.tool({
  name: "chatty",
  parameters: Schema.Struct({ id: Schema.String }),
  handler: ({ id }, call) =>
    Effect.gen(function* () {
      const probe = yield* Probe;
      yield* call.log({ level: "info", data: `${id} 1` });
      yield* Queue.offer(probe.started, id);
      yield* Queue.take(probe.release);
      yield* call.log({ level: "info", data: `${id} 2` });
      return { content: [McpSchema.text(id)] };
    }),
});

const prompts: McpServer.Prompts<never> = {
  list: Effect.succeed([{ name: "greet", description: "Says hello", arguments: [{ name: "who", required: true }] }]),
  get: (name, args) =>
    name !== "greet"
      ? Effect.succeedNone
      : args["who"] === undefined
        ? Effect.fail(McpError.invalidParams("greet needs who"))
        : Effect.succeedSome({ messages: [{ role: "user", content: McpSchema.text(`hello ${args["who"]}`) }] }),
  complete: (name, argument) =>
    Effect.succeed(
      name === "greet" && argument.name === "who"
        ? Option.some({ values: ["alice", "albert", "bob"].filter((value) => value.startsWith(argument.value)) })
        : Option.none(),
    ),
};

const resources: McpServer.Resources<never> = {
  list: Effect.succeed([{ uri: "memo://one", name: "one", mimeType: "text/plain" }]),
  templates: Effect.succeed([{ uriTemplate: "memo://{name}", name: "memo" }]),
  read: (uri) =>
    Effect.succeed(
      uri.startsWith("memo://")
        ? Option.some([{ uri, mimeType: "text/plain", text: `memo ${uri.slice(7)}` }])
        : Option.none(),
    ),
};

const definition = Effect.gen(function* () {
  const probe = yield* Probe;
  const definition: McpServer.Definition<Probe> = {
    // Two clients sharing nothing but this test server: their credentials tell their calls apart.
    clientKey: HttpHeaders.get((yield* HttpServerRequest.HttpServerRequest).headers, "authorization").pipe(
      Option.getOrElse(() => ""),
    ),
    tools: [slow, hang, chatty],
    prompts: [prompts],
    resources: [resources],
    onListen: () =>
      Effect.acquireRelease(
        Ref.update(probe.listening, (n) => n + 1),
        () => Ref.update(probe.listening, (n) => n - 1),
      ),
    onCancel: (call) => Queue.offer(probe.forwarded, call).pipe(Effect.asVoid),
  };
  return definition;
});

const layerServer = HttpRouter.serve(
  Layer.mergeAll(
    TestRoute.route("/mcp", definition),
    TestRoute.route("/empty", Effect.succeed<McpServer.Definition<never>>({ tools: [], clientKey: "empty" })),
  ),
).pipe(
  Layer.provideMerge(McpServerLive({ name: "events", version: "1.0.0", keepAliveMillis: 200 })),
  Layer.provideMerge(layerProbe),
  Layer.provideMerge(NodeHttpServer.layerTest),
);

const baseUrl = HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")));

const connect = (options: Omit<McpClient.Options, "url">, path = "/mcp") =>
  Effect.flatMap(baseUrl, (url) => makeMcpClient({ url: `${url}${path}`, ...options })).pipe(
    Effect.provide(McpHttpLive.pipe(Layer.provide(FetchHttpClient.layer))),
  );

/** Publishes with `publish` until `received` has something: a listen stream opens a little after connecting. */
const untilReceived = <A>(publish: Effect.Effect<void>, received: Queue.Queue<A>) =>
  Effect.gen(function* () {
    for (;;) {
      yield* publish;
      const got = yield* Queue.poll(received);
      if (Option.isSome(got)) {
        return got.value;
      }
      yield* Effect.sleep("50 millis");
    }
  }).pipe(Effect.timeout("5 seconds"));

describe("McpServer prompts, resources and events", () => {
  it.layer(layerServer, { timeout: 30_000 })((it) => {
    for (const versionNegotiation of ["auto", "legacy"] as const) {
      describe(`${versionNegotiation} negotiation`, () => {
        it.effect(
          "serves prompts with arguments, completions and an error for an unknown one",
          () =>
            Effect.gen(function* () {
              const client = yield* connect({ versionNegotiation });
              expect((yield* client.listPrompts).map((prompt) => prompt.name)).toEqual(["greet"]);
              const prompt = yield* client.getPrompt("greet", { who: "ada" });
              expect(prompt.messages).toEqual([{ role: "user", content: { type: "text", text: "hello ada" } }]);
              const missing = yield* client.getPrompt("nope").pipe(Effect.flip);
              expect(missing).toMatchObject({ code: -32_602 });
              const noWho = yield* client.getPrompt("greet").pipe(Effect.flip);
              expect(noWho.message).toContain("greet needs who");
              const completion = yield* client.complete(
                { type: "ref/prompt", name: "greet" },
                { name: "who", value: "al", context: {} },
              );
              expect(completion.values).toEqual(["alice", "albert"]);
            }).pipe(Effect.scoped, TestClock.withLive),
          15_000,
        );

        it.effect(
          "serves resources and templates",
          () =>
            Effect.gen(function* () {
              const client = yield* connect({ versionNegotiation });
              expect((yield* client.listResources).map((resource) => resource.uri)).toEqual(["memo://one"]);
              expect((yield* client.listResourceTemplates).map((template) => template.uriTemplate)).toEqual([
                "memo://{name}",
              ]);
              expect(yield* client.readResource("memo://two")).toEqual([
                { uri: "memo://two", mimeType: "text/plain", text: "memo two" },
              ]);
              expect(yield* client.readResource("other://x").pipe(Effect.flip)).toMatchObject({ code: -32_602 });
            }).pipe(Effect.scoped, TestClock.withLive),
          15_000,
        );

        it.effect(
          "forwards progress and log messages of a call",
          () =>
            Effect.gen(function* () {
              const client = yield* connect({ versionNegotiation });
              const progress: Array<McpSchema.Progress> = [];
              const logs: Array<unknown> = [];
              const result = yield* client.callTool(
                "slow",
                {},
                {
                  onProgress: (update) => Effect.sync(() => progress.push(update)),
                  onLog: (message) => Effect.sync(() => logs.push(message.data)),
                },
              );
              expect(result.content).toEqual([{ type: "text", text: "with progress" }]);
              expect(progress).toEqual([
                { progress: 1, total: 2, message: "half way" },
                { progress: 2, total: 2 },
              ]);
              expect(logs).toEqual(["working"]);
            }).pipe(Effect.scoped, TestClock.withLive),
          15_000,
        );

        it.effect(
          "hands each of two overlapping calls on one connection its own log messages",
          () =>
            Effect.gen(function* () {
              const client = yield* connect({ versionNegotiation });
              const logsOf = (id: string, owner: string) =>
                Effect.gen(function* () {
                  const logs: Array<unknown> = [];
                  yield* client.callTool(
                    "chatty",
                    { id },
                    { logOwner: owner, onLog: (message) => Effect.sync(() => logs.push(message.data)) },
                  );
                  return logs;
                });
              const probe = yield* Probe;
              const both = yield* Effect.forkChild(
                Effect.all([logsOf("a", "ann"), logsOf("b", "bob")], { concurrency: 2 }),
              );
              // Both run before either finishes; with different owners, a message that named no call would reach
              // neither, so each got only its own.
              yield* Queue.take(probe.started);
              yield* Queue.take(probe.started);
              yield* Queue.offerAll(probe.release, [undefined, undefined]);
              const [a, b] = yield* Fiber.join(both);
              expect(a).toEqual(["a 1", "a 2"]);
              expect(b).toEqual(["b 1", "b 2"]);
            }).pipe(Effect.scoped, TestClock.withLive),
          15_000,
        );

        it.effect(
          "cancels the call on the server when the caller interrupts it",
          () =>
            Effect.gen(function* () {
              const probe = yield* Probe;
              const client = yield* connect({ versionNegotiation });
              const id = `cancel-${versionNegotiation}`;
              const fiber = yield* Effect.forkChild(client.callTool("hang", { id }));
              expect(yield* Queue.take(probe.started)).toBe(id);
              yield* Fiber.interrupt(fiber);
              expect(yield* Queue.take(probe.interrupted).pipe(Effect.timeout("5 seconds"))).toBe(id);
            }).pipe(Effect.scoped, TestClock.withLive),
          15_000,
        );

        it.effect(
          "times a call out, cancelling it on the server",
          () =>
            Effect.gen(function* () {
              const probe = yield* Probe;
              const client = yield* connect({ versionNegotiation });
              const id = `timeout-${versionNegotiation}`;
              const error = yield* client.callTool("hang", { id }, { timeout: "300 millis" }).pipe(Effect.flip);
              expect(error).toBeInstanceOf(McpError.McpTimeoutError);
              expect(yield* Queue.take(probe.started)).toBe(id);
              expect(yield* Queue.take(probe.interrupted).pipe(Effect.timeout("5 seconds"))).toBe(id);
            }).pipe(Effect.scoped, TestClock.withLive),
          15_000,
        );

        it.effect(
          "delivers list changes to a listening client and runs onListen while it listens",
          () =>
            Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const probe = yield* Probe;
              const received = yield* Queue.unbounded<McpClient.Notification>();
              yield* Effect.scoped(
                Effect.gen(function* () {
                  yield* connect({ versionNegotiation, onNotification: (n) => Queue.offer(received, n) });
                  // A listen stream opens with every list changed (see the resync cases below); a prompts change
                  // published after arrives as well.
                  const prompts = McpClient.Notification.ListChanged({ list: "prompts" });
                  const first = yield* untilReceived(server.notifier.promptsChanged, received).pipe(
                    Effect.repeat({ until: (notification) => Equal.equals(notification, prompts) }),
                  );
                  expect(first).toEqual(prompts);
                  expect(yield* Ref.get(probe.listening)).toBeGreaterThan(0);
                }),
              );
              // Closing the client closes its stream, which releases what onListen holds.
              yield* Effect.gen(function* () {
                while ((yield* Ref.get(probe.listening)) > 0) {
                  yield* Effect.sleep("20 millis");
                }
              }).pipe(Effect.timeout("5 seconds"));
            }).pipe(TestClock.withLive),
          15_000,
        );
      });
    }

    it.effect(
      "delivers updates of a subscribed resource on the 2026-07-28 revision",
      () =>
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const received = yield* Queue.unbounded<McpClient.Notification>();
          const client = yield* connect({ onNotification: (n) => Queue.offer(received, n) });
          expect(client.supportsSubscriptions).toBe(true);
          yield* client.subscribeResource("memo://one");
          const update = yield* untilReceived(server.notifier.resourceUpdated("memo://one"), received).pipe(
            Effect.asSome,
            Effect.repeat({ until: Option.exists(McpClient.Notification.$is("ResourceUpdated")) }),
          );
          expect(update).toEqual(Option.some(McpClient.Notification.ResourceUpdated({ uri: "memo://one" })));
          const legacy = yield* connect({ versionNegotiation: "legacy" });
          expect(legacy.supportsSubscriptions).toBe(false);
        }).pipe(Effect.scoped, TestClock.withLive),
      15_000,
    );

    it.effect(
      "opens every 2026-07-28 listen stream with all three list_changed, so a reconnecting client lists again",
      () =>
        Effect.gen(function* () {
          const received = yield* Queue.unbounded<McpClient.Notification>();
          yield* connect({ onNotification: (n) => Queue.offer(received, n) });
          const lists = new Set<string>();
          while (lists.size < 3) {
            const notification = yield* Queue.take(received).pipe(Effect.timeout("5 seconds"));
            if (McpClient.Notification.$is("ListChanged")(notification)) {
              lists.add(notification.list);
            }
          }
          expect([...lists].toSorted()).toEqual(["prompts", "resources", "tools"]);
        }).pipe(Effect.scoped, TestClock.withLive),
      15_000,
    );

    it.effect(
      "gives 2025-era GET streams event IDs, and a stream resumed with Last-Event-ID every list_changed",
      () =>
        Effect.gen(function* () {
          const url = yield* baseUrl;
          const http = yield* HttpClient.HttpClient;
          /** The first `frames` SSE frames of a GET stream. */
          const frames = (headers: Record<string, string>, count: number) =>
            http
              .execute(
                HttpClientRequest.get(`${url}/mcp`).pipe(
                  HttpClientRequest.setHeaders({ accept: "text/event-stream", ...headers }),
                ),
              )
              .pipe(
                Effect.flatMap((response) =>
                  response.stream.pipe(
                    Stream.decodeText,
                    Stream.splitLines,
                    Stream.filter((line) => line.length > 0 && !line.startsWith(":")),
                    Stream.take(count),
                    Stream.runCollect,
                  ),
                ),
                Effect.scoped,
                Effect.timeout("5 seconds"),
              );
          const fresh = yield* frames({}, 1);
          expect(fresh[0]).toMatch(/^id: [0-9a-f-]+-0$/);
          const resumed = yield* frames({ "last-event-id": "earlier-7" }, 11);
          const data = resumed.filter((line) => line.startsWith("data: {"));
          expect(data).toEqual([
            'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}',
            'data: {"jsonrpc":"2.0","method":"notifications/prompts/list_changed"}',
            'data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed"}',
          ]);
          expect(resumed.filter((line) => line.startsWith("id: ")).length).toBe(4);
        }).pipe(Effect.provide(FetchHttpClient.layer), TestClock.withLive),
      15_000,
    );

    it.effect(
      "tells apart the calls of two 2025-era clients that share a credential and request IDs",
      () =>
        Effect.gen(function* () {
          const probe = yield* Probe;
          const first = yield* connect({ versionNegotiation: "legacy" });
          const second = yield* connect({ versionNegotiation: "legacy" });
          // Both clients number their requests alike, so both calls have the same JSON-RPC ID.
          const one = yield* Effect.forkChild(first.callTool("hang", { id: "shared-1" }));
          expect(yield* Queue.take(probe.started)).toBe("shared-1");
          const two = yield* Effect.forkChild(second.callTool("hang", { id: "shared-2" }));
          expect(yield* Queue.take(probe.started)).toBe("shared-2");
          yield* Fiber.interrupt(one);
          expect(yield* Queue.take(probe.interrupted).pipe(Effect.timeout("5 seconds"))).toBe("shared-1");
          // The other call runs on.
          expect(yield* Queue.poll(probe.interrupted).pipe(Effect.delay("300 millis"))).toEqual(Option.none());
          yield* Fiber.interrupt(two);
          expect(yield* Queue.take(probe.interrupted).pipe(Effect.timeout("5 seconds"))).toBe("shared-2");
        }).pipe(Effect.scoped, TestClock.withLive),
      15_000,
    );

    it.effect(
      "forwards a cancellation of a call it does not run, and cancels one that another replica was told about",
      () =>
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const probe = yield* Probe;
          const url = yield* baseUrl;
          const http = yield* HttpClient.HttpClient;
          const post = (body: Schema.Json, headers: Record<string, string> = {}) =>
            http.execute(
              HttpClientRequest.post(`${url}/mcp`).pipe(
                HttpClientRequest.setHeaders({ accept: "application/json, text/event-stream", ...headers }),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            );
          const initialized = yield* post({
            jsonrpc: "2.0",
            id: 0,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
          });
          const session = initialized.headers["mcp-session-id"] ?? "";
          expect(session).toMatch(/^[0-9a-f-]{36}$/);
          const headers = { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" };

          // Nothing runs under request 7 here: the cancellation goes to `onCancel` with the call's key. Earlier tests'
          // clients cancel their listen requests when they close, so what they forwarded goes first.
          yield* Queue.clear(probe.forwarded);
          yield* post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }, headers);
          const key = yield* Queue.take(probe.forwarded).pipe(Effect.timeout("5 seconds"));
          expect(key).toContain(session);
          expect(key.endsWith("n:7")).toBe(true);

          // A cancellation that overtook its call (another replica heard it first) cancels the call as it starts.
          expect(yield* server.cancel(key)).toBe(false);
          const call = yield* Effect.forkChild(
            post(
              { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "hang", arguments: { id: "late" } } },
              headers,
            ).pipe(Effect.flatMap((response) => response.text)),
          );
          const interrupted = yield* Queue.take(probe.interrupted).pipe(Effect.timeout("5 seconds"));
          expect(interrupted).toBe("late");
          yield* Fiber.interrupt(call);
          // Whether the late call got to start is a race; it is over either way.
          yield* Queue.clear(probe.started);

          // And one running here is cancelled by key, as the event from another replica does.
          const running = yield* Effect.forkChild(
            post(
              { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "hang", arguments: { id: "remote" } } },
              headers,
            ).pipe(Effect.flatMap((response) => response.text)),
          );
          expect(yield* Queue.take(probe.started)).toBe("remote");
          expect(yield* server.cancel(key.replace(/n:7$/, "n:8"))).toBe(true);
          expect(yield* Queue.take(probe.interrupted).pipe(Effect.timeout("5 seconds"))).toBe("remote");
          // Its request still ends, with an answer saying so rather than a failure.
          const answered = yield* Fiber.join(running).pipe(Effect.timeout("5 seconds"));
          expect(answered).toContain("The call of hang was cancelled");
          expect(answered).not.toContain("failed unexpectedly");
        }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), TestClock.withLive),
      15_000,
    );

    it.effect(
      "advertises tools, prompts and resources and answers raw tools/list without any",
      () =>
        Effect.gen(function* () {
          const empty = yield* connect({ versionNegotiation: "legacy" }, "/empty");
          expect(yield* empty.listTools).toEqual([]);
          expect(yield* empty.listPrompts).toEqual([]);
          expect(yield* empty.listResources).toEqual([]);

          const url = yield* baseUrl;
          const http = yield* HttpClient.HttpClient;
          const post = (body: Schema.Json) =>
            http
              .execute(
                HttpClientRequest.post(`${url}/empty`).pipe(
                  HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
                  HttpClientRequest.bodyJsonUnsafe(body),
                ),
              )
              .pipe(Effect.flatMap((response) => response.text));
          const init = yield* post({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
          });
          expect(init).toContain('"tools":{"listChanged":true}');
          expect(init).toContain('"prompts":{"listChanged":true}');
          expect(init).toContain('"resources":{"listChanged":true}');
          const tools = yield* post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
          expect(tools).toContain('"tools":[]');
        }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), TestClock.withLive),
      15_000,
    );
  });
});
