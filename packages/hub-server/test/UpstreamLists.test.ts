import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Configuration from "../src/Configuration.ts";
import * as EventBus from "../src/EventBus.ts";
import * as UpstreamTools from "../src/UpstreamTools.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestServer from "./TestServer.ts";

/**
 * How a fake upstream server answers `tools/list`: with `tools` (`ok`), with 500 (`down`), or not at all (`hang`).
 * `listings` counts the `tools/list` requests it got.
 */
interface Flaky {
  readonly mode: "ok" | "down" | "hang";
  readonly tools: ReadonlyArray<string>;
  readonly listings: number;
}

const initial: Flaky = { mode: "ok", tools: ["read", "write"], listings: 0 };

/** The fake servers at `/up/flaky/mcp?server=<name>` by name: each test's is a server of its own, pooled apart. */
class FlakyServers extends Context.Service<FlakyServers, Ref.Ref<ReadonlyMap<string, Flaky>>>()(
  "@agx-hub/server/test/UpstreamLists.test/FlakyServers",
) {}

const flakyOf = (name: string) =>
  Effect.map(Effect.service(FlakyServers), (servers) => ({
    get: Effect.map(Ref.get(servers), (all) => all.get(name) ?? initial),
    update: (change: (flaky: Flaky) => Flaky) =>
      Ref.updateAndGet(servers, (all) => new Map(all).set(name, change(all.get(name) ?? initial))).pipe(
        Effect.map((all) => all.get(name) ?? initial),
      ),
  }));

const JsonRpcMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  method: Schema.optionalKey(Schema.String),
});

/**
 * 2025-era MCP servers answering JSON, with tools whose listing the test controls. They advertise no `listChanged`, so
 * agx hub keeps no notification stream to them and every change the test sees comes from agx hub listing them again.
 */
const flaky = HttpRouter.use((router) =>
  router.add(
    "*",
    "/up/flaky/mcp",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.method !== "POST") {
        return HttpServerResponse.empty({ status: 405 });
      }
      const server = yield* flakyOf(new URL(request.url, "http://x").searchParams.get("server") ?? "");
      const message = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(JsonRpcMessage)),
        Effect.orDie,
      );
      if (message.id === undefined) {
        return HttpServerResponse.empty({ status: 202 });
      }
      const answer = (result: Schema.Json) => HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: message.id, result });
      switch (message.method) {
        case "initialize":
          return answer({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "flaky", version: "1.0.0" },
          });
        case "tools/list": {
          const now = yield* server.update((current) => ({ ...current, listings: current.listings + 1 }));
          if (now.mode === "down") {
            return HttpServerResponse.text("down for maintenance", { status: 500 });
          }
          if (now.mode === "hang") {
            return yield* Effect.never;
          }
          return answer({ tools: now.tools.map((name) => ({ name, inputSchema: { type: "object" } })) });
        }
        case "ping":
          return answer({});
        default:
          return HttpServerResponse.jsonUnsafe({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32_601, message: "Method not found" },
          });
      }
    }),
  ),
);

const layer = TestServer.layer.pipe(
  Layer.provideMerge(FakeUpstreams.layerWith(flaky)),
  Layer.provideMerge(Layer.effect(FlakyServers, Ref.make<ReadonlyMap<string, Flaky>>(new Map()))),
);

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

/** An owner of a new organization with an API token, and a flaky server of its own on for the organization. */
const setup = Effect.fn("setup")(function* (name: string, mode: Flaky["mode"] = "ok") {
  const configuration = yield* Configuration.Configuration;
  const { userId, membership, secret } = yield* TestServer.harness(`${name}-owner`, {
    organization: { id: `org-${name}`, name, role: "owner" },
  });
  const url = `${yield* FakeUpstreams.Origin}/up/flaky/mcp?server=${name}`;
  yield* TestServer.createResource(
    membership.id,
    {
      id: rid("flaky"),
      name: "Flaky",
      description: "",
      spec: Resource.ResourceSpec.cases.McpServer.make({
        url,
        auth: [Resource.McpAuthMethod.cases.None.make({})],
        policy: Resource.defaultPolicy,
      }),
    },
    null,
  );
  yield* configuration.createRule(membership, userId, {
    name: "Enable flaky",
    owner: Rule.Owner.cases.Org.make({}),
    on: [Bundle.Item.cases.Resource.make({ resourceId: rid("flaky") })],
    mode: "default",
  });
  const server = yield* flakyOf(name);
  yield* server.update((current) => ({ ...current, mode }));
  const client = yield* TestServer.connect(secret, { versionNegotiation: "legacy" });
  /** The flaky server's tools the harness is served, by their names there. */
  const names = Effect.map(client.listTools, (tools) =>
    tools.flatMap((tool) => (tool.name.startsWith("flaky__") ? [tool.name.slice("flaky__".length)] : [])),
  );
  return { url, server, names };
});

/** Waits on the real clock (agx hub's own waits run on the test clock) until `done` holds. */
const eventually = <E, R>(done: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (yield* done) {
        return;
      }
      yield* TestClock.withLive(Effect.sleep("20 millis"));
    }
    return yield* Effect.die("gave up waiting");
  });

/** Joins `fiber`, moving the test clock a second at a time while it waits on it. */
const joinAdvancing = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    for (let second = 0; second < 15; second++) {
      const done = fiber.pollUnsafe();
      if (done !== undefined) {
        return yield* Fiber.join(fiber);
      }
      yield* TestClock.adjust("1 second");
      yield* TestClock.withLive(Effect.sleep("50 millis"));
    }
    return yield* Effect.die("gave up waiting");
  });

const listed = (server: { readonly get: Effect.Effect<Flaky> }, count: number) =>
  Effect.map(server.get, (current) => current.listings >= count);

describe("upstream lists", () => {
  it.layer(layer)((it) => {
    it.effect("keep serving a server's tools when listing it again fails", () =>
      Effect.gen(function* () {
        const upstream = yield* UpstreamTools.UpstreamTools;
        const { url, server, names } = yield* setup("down");
        expect(yield* names).toEqual(["read", "write"]);

        yield* server.update((current) => ({ ...current, mode: "down" }));
        // The list is old: it is served while the server is listed again, which fails.
        yield* TestClock.adjust("6 minutes");
        expect(yield* names).toEqual(["read", "write"]);
        yield* eventually(listed(server, 2));
        expect(yield* names).toEqual(["read", "write"]);

        // The server announced a change: it is listed again before the answer, and fails again.
        yield* upstream.invalidate(url, "tools");
        expect(yield* names).toEqual(["read", "write"]);
        expect((yield* server.get).listings).toBe(3);
      }).pipe(Effect.scoped),
    );

    it.effect("answer with a server's last tools when listing it again takes long", () =>
      Effect.gen(function* () {
        const upstream = yield* UpstreamTools.UpstreamTools;
        const { url, server, names } = yield* setup("slow");
        expect(yield* names).toEqual(["read", "write"]);

        yield* server.update((current) => ({ ...current, mode: "hang" }));
        yield* upstream.invalidate(url, "tools");
        const listing = yield* Effect.forkChild(names);
        yield* eventually(listed(server, 2));
        yield* TestClock.adjust("3 seconds");
        expect(yield* Fiber.join(listing)).toEqual(["read", "write"]);
      }).pipe(Effect.scoped),
    );

    it.effect("answer without a server never listed when listing it takes long, and announce it once listed", () =>
      Effect.gen(function* () {
        const events = yield* EventBus.EventBus;
        const heard = yield* events.subscribe;
        // Connecting lists it: that listing hangs, and `initialize` is answered without it after the wait.
        const connecting = yield* Effect.forkChild(setup("never", "hang"));
        yield* eventually(listed(yield* flakyOf("never"), 1));
        const { url, server, names } = yield* joinAdvancing(connecting);
        expect(yield* joinAdvancing(yield* Effect.forkChild(names))).toEqual([]);

        // The listing times out; the next one, after a while, finds the tools and announces them.
        yield* TestClock.adjust("20 seconds");
        yield* server.update((current) => ({ ...current, mode: "ok" }));
        yield* TestClock.adjust("30 seconds");
        yield* eventually(Effect.map(names, (now) => now.length > 0));
        expect(yield* names).toEqual(["read", "write"]);
        const announced = (yield* PubSub.takeUpTo(heard, 100)).filter(
          (event) => EventBus.Event.guards.UpstreamChanged(event) && event.url === url,
        );
        expect(announced).toEqual([EventBus.Event.cases.UpstreamChanged.make({ url, list: "tools" })]);
      }).pipe(Effect.scoped),
    );

    it.effect("announce a change only when listing a server again finds its tools changed", () =>
      Effect.gen(function* () {
        const events = yield* EventBus.EventBus;
        const { url, server, names } = yield* setup("changes");
        expect(yield* names).toEqual(["read", "write"]);
        const heard = yield* events.subscribe;
        const announced = Effect.map(PubSub.takeUpTo(heard, 100), (all) =>
          all.filter((event) => EventBus.Event.guards.UpstreamChanged(event) && event.url === url),
        );

        // Listed again, the same tools: nothing to announce.
        yield* TestClock.adjust("6 minutes");
        expect(yield* names).toEqual(["read", "write"]);
        yield* eventually(listed(server, 2));
        yield* TestClock.withLive(Effect.sleep("200 millis"));
        expect(yield* announced).toEqual([]);

        // Listed again, a tool more: announced once, and served from then on.
        yield* server.update((current) => ({ ...current, tools: ["read", "write", "delete"] }));
        yield* TestClock.adjust("6 minutes");
        expect(yield* names).toEqual(["read", "write"]);
        yield* eventually(Effect.map(names, (now) => now.includes("delete")));
        expect(yield* announced).toEqual([EventBus.Event.cases.UpstreamChanged.make({ url, list: "tools" })]);
      }).pipe(Effect.scoped),
    );
  });
});
