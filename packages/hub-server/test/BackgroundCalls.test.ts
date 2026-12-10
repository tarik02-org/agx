// @effect-diagnostics unstableApiUsage:off experimentalApiUsage:off
import type * as Approval from "@agx-hub/domain/Approval";
import * as Audit from "@agx-hub/domain/Audit";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpClient from "@agx-hub/mcp/McpClient";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import { makeMcpServer } from "@agx-hub/mcp/McpServerLive";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as AccessGrants from "../src/AccessGrants.ts";
import * as Approvals from "../src/Approvals.ts";
import { AuthLive } from "../src/AuthLive.ts";
import { AuthConfigTest } from "../src/AuthConfigTest.ts";
import * as BackgroundCalls from "../src/BackgroundCalls.ts";
import * as BackgroundCallStore from "../src/BackgroundCallStore.ts";
import * as BackgroundCallWorker from "../src/BackgroundCallWorker.ts";
import { BlobStoreLive } from "../src/BlobStoreLive.ts";
import { makeCleanup } from "../src/CleanupLive.ts";
import * as Configuration from "../src/Configuration.ts";
import { EventBusTest } from "../src/EventBusTest.ts";
import * as McpContexts from "../src/McpContexts.ts";
import * as NetworkGuard from "../src/NetworkGuard.ts";
import { makeNetworkGuard } from "../src/NetworkGuardLive.ts";
import * as Server from "../src/Server.ts";
import type * as ServerConfig from "../src/ServerConfig.ts";
import { ServerConfigTest } from "../src/ServerConfigTest.ts";
import * as UpstreamCredentials from "../src/UpstreamCredentials.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestDatabase from "./TestDatabase.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;
const conn = Resource.ConnectionName.make;

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? String(block["text"]) : "")).join("\n");

const decodeDetached = Schema.decodeUnknownEffect(BackgroundCalls.DetachedResult);
const decodeDetail = Schema.decodeUnknownEffect(BackgroundCalls.CallDetail);
const decodeWait = Schema.decodeUnknownEffect(
  Schema.Struct({ timed_out: Schema.Boolean, calls: Schema.Array(BackgroundCalls.CallDetail) }),
);
const decodeList = Schema.decodeUnknownEffect(Schema.Struct({ calls: Schema.Array(BackgroundCalls.CallSummary) }));
const decodeWatch = Schema.decodeUnknownEffect(
  Schema.Struct({
    watch_id: BackgroundCallStore.WatchId,
    call_id: BackgroundCallStore.CallId,
    callback_url: Schema.String,
    status: BackgroundCallStore.DeliveryStatus,
  }),
);
const decodeWebhookJson = Schema.decodeUnknownEffect(Schema.fromJsonString(BackgroundCalls.WebhookPayload));

const callTimeout = "1 hour";

const getOrCreateGate = (
  ref: Ref.Ref<Map<string, Deferred.Deferred<void>>>,
  key: string,
): Effect.Effect<Deferred.Deferred<void>> =>
  Effect.gen(function* () {
    const current = yield* Ref.get(ref);
    const existing = current.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created = yield* Deferred.make<void>();
    return yield* Ref.modify(ref, (map) => {
      const again = map.get(key);
      if (again !== undefined) {
        return [again, map] as const;
      }
      return [created, new Map(map).set(key, created)] as const;
    });
  });

/** Controllable slow upstream MCP server: each `work({ key })` waits on its named gate and counts invocations. */
interface SlowControls {
  readonly origin: string;
  readonly started: (key: string) => Effect.Effect<void>;
  readonly release: (key: string) => Effect.Effect<void>;
  readonly invocations: (key: string) => Effect.Effect<number>;
}

const makeSlowUpstream = Effect.gen(function* () {
  const gates = yield* Ref.make(new Map<string, Deferred.Deferred<void>>());
  const reached = yield* Ref.make(new Map<string, Deferred.Deferred<void>>());
  const counts = yield* Ref.make(new Map<string, number>());

  const workTool = McpServer.tool({
    name: "work",
    description: "Waits until its gate is released, then returns done",
    parameters: Schema.Struct({
      key: Schema.String,
      size: Schema.optionalKey(Schema.Int),
      notify: Schema.optionalKey(Schema.Boolean),
      fail: Schema.optionalKey(Schema.Boolean),
    }),
    handler: ({ key, size, notify, fail }, call) =>
      Effect.gen(function* () {
        yield* Ref.update(counts, (map) => new Map(map).set(key, (map.get(key) ?? 0) + 1));
        if (notify === true) {
          yield* call.progress({ progress: 1, total: 2, message: `before-detach:${key}` });
        }
        const reachedGate = yield* getOrCreateGate(reached, key);
        yield* Deferred.succeed(reachedGate, undefined);
        const gate = yield* getOrCreateGate(gates, key);
        yield* Deferred.await(gate);
        if (notify === true) {
          yield* call.progress({ progress: 2, total: 2, message: `after-detach:${key}` });
        }
        if (fail === true) {
          return { content: [McpSchema.text(`boom: ${key}`)], isError: true };
        }
        const text = size === undefined ? `done: ${key}` : `prefix:${key}:${"x".repeat(size)}`;
        return { content: [McpSchema.text(text)] };
      }),
  });

  const fastTool = McpServer.tool({
    name: "fast",
    description: "Returns immediately",
    parameters: Schema.Struct({ value: Schema.String }),
    handler: ({ value }) => Effect.succeed({ content: [McpSchema.text(`fast:${value}`)] }),
  });

  const route = HttpRouter.use((router) =>
    Effect.gen(function* () {
      const server = yield* makeMcpServer({ name: "slow", version: "1.0.0" });
      yield* router.add("*", "/up/slow/mcp", server.serve({ tools: [workTool, fastTool], clientKey: "slow" }));
    }),
  );

  const serverContext = yield* Layer.build(HttpRouter.serve(route).pipe(Layer.provideMerge(NodeHttpServer.layerTest)));
  const origin = yield* HttpServer.addressFormattedWith((address) =>
    Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")),
  ).pipe(Effect.provide(serverContext));

  const controls: SlowControls = {
    origin,
    started: (key) => Effect.flatMap(getOrCreateGate(reached, key), Deferred.await),
    release: (key) =>
      Effect.flatMap(getOrCreateGate(gates, key), (gate) => Effect.asVoid(Deferred.succeed(gate, undefined))),
    invocations: (key) => Effect.map(Ref.get(counts), (map) => map.get(key) ?? 0),
  };
  return controls;
});

interface RecordedWebhook {
  readonly url: string;
  readonly rawBody: string;
  readonly payload: BackgroundCalls.WebhookPayload | null;
  readonly signature: string | null;
}

interface FakeWebhookReceiver {
  readonly received: Ref.Ref<ReadonlyArray<RecordedWebhook>>;
  readonly responder: Ref.Ref<(url: string, attemptIndex: number) => Response>;
  readonly setRebindTarget: (ipAddress: string) => Effect.Effect<void>;
  readonly layerHttp: Layer.Layer<HttpClient.HttpClient>;
  readonly layerDns: Layer.Layer<Dns.Dns>;
  readonly layerNetworkGuard: Layer.Layer<NetworkGuard.NetworkGuard, never, Dns.Dns | HttpClient.HttpClient>;
}

const ip = (text: string) => Result.getOrThrow(NetAddress.ipFromString(text));

const makeWebhookBoundary = Effect.gen(function* () {
  const received = yield* Ref.make<ReadonlyArray<RecordedWebhook>>([]);
  const attemptsByUrl = yield* Ref.make(new Map<string, number>());
  const responder = yield* Ref.make<(url: string, attemptIndex: number) => Response>(
    () => new Response("ok", { status: 200 }),
  );
  const rebindIp = yield* Ref.make("93.184.216.34");

  const dnsLookup = (host: string): Effect.Effect<ReadonlyArray<NetAddress.IpAddress>, Dns.DnsError> =>
    Effect.gen(function* () {
      const lower = host.toLowerCase();
      if (lower === "hooks.example.com" || lower === "redirect.example.com") {
        return [ip("93.184.216.34")];
      }
      if (lower === "internal.example.com") {
        return [ip("127.0.0.1")];
      }
      if (lower === "metadata.example.com") {
        return [ip("169.254.169.254")];
      }
      if (lower === "rebind.example.com") {
        return [ip(yield* Ref.get(rebindIp))];
      }
      if (lower === "nxdomain.example.com") {
        return yield* new Dns.DnsError({
          reason: "NotFound",
          method: "lookup",
          hostname: host,
        });
      }
      return [ip("127.0.0.1")];
    });

  const layerDns = Layer.succeed(
    Dns.Dns,
    Dns.make({
      lookup: (hostname) => dnsLookup(String(hostname)),
    }),
  );

  // Intercepts requests to `*.example.com` at the HttpClient boundary; forwards localhost requests to FetchHttpClient.
  const layerHttp = Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const real = yield* HttpClient.HttpClient;
      return HttpClient.make((request, url) => {
        if (!url.hostname.endsWith(".example.com")) {
          return real.execute(request);
        }
        return Effect.gen(function* () {
          const bodyBytes = Predicate.isTagged(request.body, "Uint8Array") ? request.body.body : new Uint8Array();
          const rawBody = new TextDecoder().decode(bodyBytes);
          const payload = yield* decodeWebhookJson(rawBody).pipe(Effect.orElseSucceed(() => null));
          const signature = Option.getOrNull(Headers.get(request.headers, "x-hub-signature-256"));
          const attemptIndex = yield* Ref.modify(attemptsByUrl, (map) => {
            const next = (map.get(url.href) ?? 0) + 1;
            return [next, new Map(map).set(url.href, next)] as const;
          });
          yield* Ref.update(received, (all) => [...all, { url: url.href, rawBody, payload, signature }]);
          const respond = yield* Ref.get(responder);
          return yield* Effect.try({
            try: () => HttpClientResponse.fromWeb(request, respond(url.href, attemptIndex)),
            catch: (error) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, description: String(error) }),
              }),
          });
        });
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));

  // Keeps the real `makeNetworkGuard` policy/DNS validation while routing synthetic `*.example.com` webhook calls to
  // the fake receiver (connect-time Undici DNS pinning is tested separately against a real local listener).
  const layerNetworkGuard = Layer.effect(
    NetworkGuard.NetworkGuard,
    Effect.gen(function* () {
      const allowed = Result.getOrThrow(NetworkGuard.parseAllowed(["127.0.0.0/8"]));
      const realGuard = yield* makeNetworkGuard(allowed);
      const fakeHttp = yield* HttpClient.HttpClient;
      return NetworkGuard.NetworkGuard.of({
        ...realGuard,
        makePublicClient: (options) => {
          const base =
            options?.httpsOnly === true
              ? HttpClient.transform(fakeHttp, (response, request) =>
                  new URL(request.url).protocol === "https:"
                    ? response
                    : Effect.fail(
                        new HttpClientError.HttpClientError({
                          reason: new HttpClientError.TransportError({
                            request,
                            description: "Callback URL must use https",
                          }),
                        }),
                      ),
                )
              : fakeHttp;
          return Effect.succeed(realGuard.guardPublic(base));
        },
      });
    }),
  );

  const boundary: FakeWebhookReceiver = {
    received,
    responder,
    setRebindTarget: (next) => Ref.set(rebindIp, next),
    layerHttp,
    layerDns,
    layerNetworkGuard,
  };
  return boundary;
});

const buildServer = <E>(
  dbLayer: Layer.Layer<SqlClient.SqlClient, E>,
  boundary: FakeWebhookReceiver,
  serverConfig: Partial<ServerConfig.ServerConfig["Service"]> = {},
) =>
  HttpRouter.serve(Server.layerRoutesWith(boundary.layerNetworkGuard)).pipe(
    Layer.provideMerge(Server.layerServicesWith(boundary.layerNetworkGuard)),
    Layer.provideMerge(BlobStoreLive),
    Layer.provideMerge(AuthLive),
    Layer.provideMerge(TestServer.layerEncryption),
    Layer.provideMerge(Layer.mergeAll(dbLayer, NodeServices.layer, EventBusTest)),
    Layer.provide(AuthConfigTest()),
    Layer.provide(ServerConfigTest({ version: "1.2.3", ...serverConfig })),
    Layer.provide(Layer.merge(boundary.layerHttp, boundary.layerDns)),
    Layer.provideMerge(NodeHttpServer.layerTest),
  );

const addMcpServer = Effect.fn("addMcpServer")(function* (
  membership: Session.Membership,
  userId: Session.UserId,
  id: string,
  url: string,
  options: {
    readonly policy?: Resource.McpServerPolicy;
    readonly auth?: ReadonlyArray<Resource.McpAuthMethod>;
    readonly action?: Rule.Action;
  } = {},
) {
  const configuration = yield* Configuration.Configuration;
  yield* TestServer.createResource(
    membership.id,
    {
      id: rid(id),
      name: `Server ${id}`,
      description: "",
      spec: Resource.ResourceSpec.cases.McpServer.make({
        url,
        auth: options.auth ?? [Resource.McpAuthMethod.cases.None.make({})],
        policy: options.policy ?? Resource.defaultPolicy,
      }),
    },
    null,
  );
  yield* configuration.createRule(membership, userId, {
    owner: Rule.Owner.cases.Org.make({}),
    [Rule.listOf[options.action ?? "add"]]: [Bundle.Item.cases.Resource.make({ resourceId: rid(id) })],
    mode: "default",
  });
});

const verifyHmacSha256 = (signingKey: string, rawBody: string, headerValue: string | null) =>
  Effect.gen(function* () {
    const mac = yield* Mac.Mac;
    const encoder = new TextEncoder();
    const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(signingKey));
    const expected = `sha256=${Hex.encode(yield* mac.sign(key, encoder.encode(rawBody)))}`;
    return headerValue === expected;
  }).pipe(Effect.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))));

const waitForWebhooks = (boundary: FakeWebhookReceiver, count: number) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt++) {
      const items = yield* Ref.get(boundary.received);
      if (items.length >= count) {
        return items;
      }
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`Expected ${count} webhooks, got ${(yield* Ref.get(boundary.received)).length}`);
  });

const waitForCallStatus = (
  client: McpClient.McpClient["Service"],
  callId: BackgroundCallStore.CallId,
  expected: BackgroundCallStore.CallStatus,
) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt++) {
      const res = yield* client.callTool("hub_call_status", { call_id: callId });
      const data = yield* decodeDetail(res.structuredContent);
      if (data.status === expected) {
        return data;
      }
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`Call ${callId} did not reach status ${expected}`);
  });

const waitForWatchAttempts = (
  client: McpClient.McpClient["Service"],
  callId: BackgroundCallStore.CallId,
  callbackUrl: string,
  attempts: number,
) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt++) {
      const res = yield* client.callTool("hub_call_status", { call_id: callId });
      const data = yield* decodeDetail(res.structuredContent);
      const found = (data.watches ?? []).find((w) => w.callback_url === callbackUrl);
      if (found !== undefined && found.attempts >= attempts) {
        return found;
      }
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`Watch ${callbackUrl} did not reach ${attempts} attempts`);
  });

describe("background calls: auto-backgrounding and hub tools", () => {
  it.effect("auto-backgrounds slow upstream calls after backgroundAfter and stores their outcome", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }),
      );

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("auto-bg");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const fiber = yield* Effect.forkChild(
          client.callTool("slow__work", { key: "alpha" }, { timeout: callTimeout }),
        );
        yield* slow.started("alpha");
        yield* TestClock.adjust("5 seconds");

        const detachedRaw = yield* Fiber.join(fiber);
        expect(detachedRaw.isError).not.toBe(true);
        const detached = yield* decodeDetached(detachedRaw.structuredContent);
        expect(detached).toMatchObject({ status: "running", server: "slow", tool: "work" });
        expect(textOf(detachedRaw)).toContain(detached.call_id);

        const running = yield* decodeDetail(
          (yield* client.callTool("hub_call_status", { call_id: detached.call_id })).structuredContent,
        );
        expect(running.status).toBe("running");

        yield* slow.release("alpha");
        const completed = yield* waitForCallStatus(client, detached.call_id, "completed");
        expect(completed.result).toEqual({ content: [{ type: "text", text: "done: alpha" }] });
        expect(completed.settled_at).not.toBeNull();
        expect(yield* slow.invocations("alpha")).toBe(1);
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("stops forwarding progress and log notifications to the original request after detach", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }),
      );

      yield* Effect.gen(function* () {
        const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
        const { userId, membership, clientId, tokenId } = yield* TestServer.harness("detach-progress");
        const progressMessages = yield* Ref.make<ReadonlyArray<string>>([]);
        const logMessages = yield* Ref.make<ReadonlyArray<string>>([]);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        const observedCall: McpServer.ToolCall = {
          canElicit: false,
          canElicitUrl: false,
          elicited: () => Option.none(),
          wantsProgress: true,
          progress: (note) =>
            Ref.update(progressMessages, (all) => (note.message === undefined ? all : [...all, note.message])),
          log: (note) => Ref.update(logMessages, (all) => [...all, String(note.data)]),
        };

        const fiber = yield* Effect.forkChild(
          backgroundCalls.runInline(
            {
              organizationId: membership.id,
              userId,
              clientId,
              contextKey: { userId, clientId, apiTokenId: tokenId, oauthClientId: null, launch: null },
              kind: "hub",
              server: Audit.hubServer,
              resourceId: null,
              connectionName: null,
              tool: "demo_notify",
            },
            Duration.seconds(5),
            observedCall,
            (activeCall) =>
              Effect.gen(function* () {
                yield* activeCall.progress({ progress: 1, total: 2, message: "before-detach" });
                yield* activeCall.log({ level: "info", logger: "test", data: "log-before" });
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                yield* activeCall.progress({ progress: 2, total: 2, message: "after-detach" });
                yield* activeCall.log({ level: "info", logger: "test", data: "log-after" });
                return { content: [McpSchema.text("done")] };
              }),
          ),
        );

        yield* Deferred.await(entered);
        yield* TestClock.adjust("5 seconds");
        const detachedAnswer = yield* Fiber.join(fiber);
        expect(Predicate.isTagged(detachedAnswer, "InputRequired")).toBe(false);
        expect(yield* Ref.get(progressMessages)).toEqual(["before-detach"]);
        expect(yield* Ref.get(logMessages)).toEqual(["log-before"]);

        yield* Deferred.succeed(release, undefined);
        for (let i = 0; i < 50; i++) {
          yield* Effect.yieldNow;
        }
        expect(yield* Ref.get(progressMessages)).toEqual(["before-detach"]);
        expect(yield* Ref.get(logMessages)).toEqual(["log-before"]);
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("does not write an mcp_contexts row for fast inline calls that never detach or ask", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const base = yield* TestServer.url;
        const { userId, membership, secret } = yield* TestServer.harness("no-ctx-write");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);

        const postTool = (id: number, name: string, args: McpSchema.ToolArguments) =>
          HttpClientRequest.post(`${base}/mcp`).pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${secret}`),
            HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
            HttpClientRequest.bodyJsonUnsafe({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name, arguments: args },
            }),
            HttpClient.execute,
            Effect.flatMap((res) => res.text),
            Effect.provide(FetchHttpClient.layer),
          );

        const fastBody = yield* postTool(1, "slow__fast", { value: "hi" });
        expect(fastBody).toContain("fast:hi");
        const whoamiBody = yield* postTool(2, "hub_whoami", {});
        expect(whoamiBody).toContain("no-ctx-write");

        const rows = yield* sql<{ id: string }>`SELECT id FROM mcp_contexts WHERE user_id = ${userId}`;
        expect(rows).toEqual([]);
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("wraps hub_apply and hub_edit_skill and gives approval waits the remaining inline budget", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }),
      );

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("wrap-mgmt", { manage: true });
        const configuration = yield* Configuration.Configuration;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const member = { userId, membership };
        yield* TestServer.createResource(
          membership.id,
          {
            id: rid("doomed-wrap"),
            name: "Doomed",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({ content: "bye", order: 0 }),
          },
          null,
        );
        const client = yield* TestServer.connect(secret);

        // Destructive `hub_apply` waits up to `backgroundAfter` then detaches as `pending_approval` (never double-detaches).
        const fiber = yield* Effect.forkChild(
          client.callTool(
            "hub_apply",
            { changes: [{ op: "delete_resource", id: "doomed-wrap" }] },
            { timeout: callTimeout },
          ),
        );
        for (let i = 0; i < 200; i++) {
          if ((yield* approvals.list(member)).some((a) => a.tool === "hub_apply" && a.status === "pending")) {
            break;
          }
          yield* Effect.yieldNow;
        }
        yield* TestClock.adjust("5 seconds");

        const detached = yield* decodeDetached((yield* Fiber.join(fiber)).structuredContent);
        expect(detached).toMatchObject({ status: "pending_approval", server: "@agx-hub", tool: "hub_apply" });

        const pendingApproval = (yield* approvals.list(member)).find(
          (a) => a.tool === "hub_apply" && a.status === "pending",
        );
        expect(pendingApproval).toBeDefined();
        if (pendingApproval !== undefined) {
          yield* accessGrants.decide(member, pendingApproval.id, { approve: true });
        }
        const done = yield* waitForCallStatus(client, detached.call_id, "completed");
        expect(done.status).toBe("completed");
        expect((yield* configuration.listResources(membership.id)).some((r) => r.id === rid("doomed-wrap"))).toBe(
          false,
        );
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );
});

describe("background calls: deferred approvals and approval races", () => {
  it.effect("executes deferred pending_approval upstream calls using the user's connection at approval time", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const { userId, membership, secret } = yield* TestServer.harness("approvals-conn");
        const member = { userId, membership };

        yield* addMcpServer(membership, userId, "tok", `${upstreams}/up/tokened/mcp`, {
          auth: [Resource.McpAuthMethod.cases.Bearer.make({})],
          policy: { default: "ask", tools: {} },
        });
        yield* credentials.connect(
          member,
          rid("tok"),
          conn("default"),
          Credential.PersonalSecretInput.cases.Bearer.make({ token: "token-before-approval" }),
        );
        const client = yield* TestServer.connect(secret);

        const detached = yield* decodeDetached((yield* client.callTool("tok__whoami", {})).structuredContent);
        expect(detached).toMatchObject({ status: "pending_approval", server: "tok", tool: "whoami" });
        expect(detached.approval_url).toContain("/approvals?id=apv_");

        const pendingList = yield* approvals.list(member);
        expect(pendingList[0]?.callStatus).toBeNull();

        // Update the user's credential AFTER detaching, BEFORE approving.
        yield* credentials.connect(
          member,
          rid("tok"),
          conn("default"),
          Credential.PersonalSecretInput.cases.Bearer.make({ token: "token-at-approval-time" }),
        );
        const approvalId = pendingList[0]?.id;
        expect(approvalId).toBeDefined();
        if (approvalId !== undefined) {
          yield* accessGrants.decide(member, approvalId, { approve: true });
        }

        const completed = yield* waitForCallStatus(client, detached.call_id, "completed");
        expect(textOf(completed.result ?? { content: [] })).toContain("token-at-approval-time");
        const afterApproval = (yield* approvals.list(member)).find((a) => a.id === approvalId);
        expect(afterApproval?.callStatus).toBe("completed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("settles denied, failed, expired, management, and access pending_approval calls", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("approvals-outcomes", { manage: true });
        const member = { userId, membership };

        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        yield* addMcpServer(membership, userId, "onreq", `${upstreams}/up/beta/mcp`, { action: "request" });
        const client = yield* TestServer.connect(secret);

        // 1. Denied call
        const deniedDetached = yield* decodeDetached(
          (yield* client.callTool("alpha__echo", { text: "deny-me" })).structuredContent,
        );
        const denyApproval = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
        if (denyApproval !== undefined) {
          yield* accessGrants.decide(member, denyApproval.id, { approve: false });
        }
        const deniedDetail = yield* waitForCallStatus(client, deniedDetached.call_id, "denied");
        expect(deniedDetail.error).toContain("denied");

        // 2. Approved call whose upstream returns a tool error -> `failed`
        const failDetached = yield* decodeDetached(
          (yield* client.callTool("slow__work", { key: "fail-k", fail: true })).structuredContent,
        );
        const failApproval = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "work");
        if (failApproval !== undefined) {
          yield* accessGrants.decide(member, failApproval.id, { approve: true });
        }
        yield* slow.release("fail-k");
        const failedDetail = yield* waitForCallStatus(client, failDetached.call_id, "failed");
        expect(failedDetail.result?.isError).toBe(true);

        // 3. Deferred `hub_request_access` -> `completed` when approved
        const accessDetached = yield* decodeDetached(
          (yield* client.callTool("hub_request_access", { resource: "onreq", reason: "need beta" })).structuredContent,
        );
        expect(accessDetached).toMatchObject({ status: "pending_approval", tool: "hub_request_access" });
        const accessApproval = (yield* approvals.list(member)).find(
          (a) => a.status === "pending" && a.kind === "access",
        );
        if (accessApproval !== undefined) {
          yield* accessGrants.decide(member, accessApproval.id, { approve: true, grant: "session" });
        }
        const accessDone = yield* waitForCallStatus(client, accessDetached.call_id, "completed");
        expect(accessDone.result).toBeDefined();

        // 4. Unanswered pending approval expires after 15 minutes and fires registered watch
        const expDetached = yield* decodeDetached(
          (yield* client.callTool("alpha__echo", { text: "expire-me" })).structuredContent,
        );
        yield* client.callTool("hub_call_watch", {
          call_id: expDetached.call_id,
          callback_url: "https://hooks.example.com/expired",
        });
        yield* TestClock.adjust("16 minutes");
        const expiredDetail = yield* waitForCallStatus(client, expDetached.call_id, "expired");
        expect(expiredDetail.error).toContain("expired");
        const hooks = yield* waitForWebhooks(boundary, 1);
        expect(hooks[0]?.payload).toMatchObject({ call_id: expDetached.call_id, status: "expired" });
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("handles an approval decided before registerPendingApproval upserts the row (no sweep needed)", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const approvals = yield* Approvals.Approvals;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
        const contexts = yield* McpContexts.McpContexts;
        const { userId, membership, secret, clientId, tokenId } = yield* TestServer.harness("race-3a");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);
        const key: McpContexts.Key = {
          userId,
          clientId,
          apiTokenId: tokenId,
          oauthClientId: null,
          launch: null,
        };
        const contextId = yield* contexts.ensure(key);

        // Simulate the race: approval is created, then decided BEFORE `registerPendingApproval` inserts the call row.
        const check = yield* approvals.check(
          {
            organizationId: membership.id,
            userId,
            client: { id: clientId, name: "race-3a" },
            resourceId: rid("alpha"),
            tool: "echo",
          },
          { text: "raced" },
          contextId,
        );
        expect(Approvals.Check.guards.Pending(check)).toBe(true);
        const approvalId = check.approvalId;

        // Human approves before `registerPendingApproval` runs (no periodic sweeper is mounted in tests).
        yield* accessGrants.decide(member, approvalId, { approve: true });

        const state = yield* approvals.findState(approvalId);
        const expiresAt = Option.getOrThrow(state).expiresAt;
        const detached = yield* decodeDetached(
          (yield* backgroundCalls.registerPendingApproval({
            organizationId: membership.id,
            userId,
            clientId,
            contextKey: key,
            contextId,
            approvalId,
            kind: "upstream",
            server: "alpha",
            resourceId: rid("alpha"),
            connectionName: conn("default"),
            tool: "echo",
            expiresAt,
            payload: BackgroundCalls.DeferredPayload.cases.Upstream.make({
              args: { text: "raced" },
              agent: Audit.Agent.make({
                harness: null,
                harnessDefinition: null,
                name: "test",
                version: null,
                launch: null,
              }),
              servedId: "alpha",
              label: "Server alpha",
              policies: [{ default: "ask", tools: {} }],
            }),
          })).structuredContent,
        );

        // Worker wakes immediately without any sweep and runs the call to `completed`.
        const done = yield* waitForCallStatus(client, detached.call_id, "completed");
        expect(done.result).toMatchObject({ content: [{ type: "text", text: "alpha: raced" }] });
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("expirePending skips approved rows and reconcile handles decided approvals before expiring", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const sql = yield* SqlClient.SqlClient;
        const store = yield* BackgroundCallStore.BackgroundCallStore;
        const worker = yield* BackgroundCallWorker.BackgroundCallWorker;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("race-3b");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const detached = yield* decodeDetached(
          (yield* client.callTool("alpha__echo", { text: "near-expiry" })).structuredContent,
        );
        const apv = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
        expect(apv).toBeDefined();
        if (apv === undefined) {
          return;
        }

        // Simulate an approval decided in the DB right before `background_calls.expires_at` passed (without the event
        // reaching the worker yet, e.g. across a restart).
        const now = yield* DateTime.now;
        const decidedAt = DateTime.toDateUtc(now);
        const approvedExpiresAt = DateTime.toDateUtc(DateTime.add(now, { minutes: 5 }));
        const pastCallExpiry = DateTime.toDateUtc(DateTime.subtract(now, { minutes: 1 }));
        yield* sql`
          UPDATE approvals
          SET status = 'approved', granted = 'once', decided_at = ${decidedAt}, expires_at = ${approvedExpiresAt}
          WHERE id = ${apv.id}
        `;
        yield* sql`
          UPDATE background_calls SET expires_at = ${pastCallExpiry} WHERE id = ${detached.call_id}
        `;

        // `expirePending` must NOT expire the call whose approval is already `approved`.
        const expired = yield* store.expirePending({
          now: DateTime.toDateUtc(yield* DateTime.now),
          errorMessage: BackgroundCalls.expiredErrorMessage,
        });
        expect(expired).not.toContain(detached.call_id);

        // `reconcile` handles decided approvals first and runs the call to `completed`.
        yield* worker.reconcile;
        const done = yield* waitForCallStatus(client, detached.call_id, "completed");
        expect(done.result).toMatchObject({ content: [{ type: "text", text: "alpha: near-expiry" }] });
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("settles a pending_approval call as expired when another call consumes its approval", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const sql = yield* SqlClient.SqlClient;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("race-used");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const detached = yield* decodeDetached(
          (yield* client.callTool("alpha__echo", { text: "shared-apv" })).structuredContent,
        );
        const apv = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
        expect(apv).toBeDefined();
        if (apv === undefined) {
          return;
        }

        // Approve in DB without waking the worker, then an identical inline retry consumes the approval (`used`).
        const now = yield* DateTime.now;
        const decidedAt = DateTime.toDateUtc(now);
        const approvedExpiresAt = DateTime.toDateUtc(DateTime.add(now, { minutes: 5 }));
        yield* sql`
          UPDATE approvals
          SET status = 'approved', granted = 'once', decided_at = ${decidedAt}, expires_at = ${approvedExpiresAt}
          WHERE id = ${apv.id}
        `;
        const inlineRetry = yield* client.callTool("alpha__echo", { text: "shared-apv" });
        expect(textOf(inlineRetry)).toBe("alpha: shared-apv");

        // The pending background call must settle immediately as `expired` rather than hanging for 15 minutes.
        const settled = yield* waitForCallStatus(client, detached.call_id, "expired");
        expect(settled.error).toContain("used by another call");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );
});

describe("background calls: start, wait, list, and ownership", () => {
  it.effect("hub_call_start always returns a call_id for upstream, access, and management tools", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const approvals = yield* Approvals.Approvals;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const { userId, membership, secret } = yield* TestServer.harness("start-always-id", { manage: true });
        const member = { userId, membership };

        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`);
        yield* addMcpServer(membership, userId, "onreq", `${upstreams}/up/beta/mcp`, { action: "request" });
        yield* TestServer.createResource(
          membership.id,
          {
            id: rid("del-start"),
            name: "Del",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({ content: "del", order: 0 }),
          },
          null,
        );
        const client = yield* TestServer.connect(secret);

        // 1. Upstream tool
        const upDetached = yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s1" } }))
            .structuredContent,
        );
        expect(upDetached.status).toBe("running");
        yield* slow.release("s1");
        yield* waitForCallStatus(client, upDetached.call_id, "completed");

        // 2. `hub_request_access` for an ALREADY-ON server still returns a `call_id`
        const alreadyOn = yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            tool: "hub_request_access",
            arguments: { resource: "alpha", reason: "already on" },
          })).structuredContent,
        );
        expect(alreadyOn.status).toBe("running");
        const alreadyDone = yield* waitForCallStatus(client, alreadyOn.call_id, "completed");
        expect(textOf(alreadyDone.result ?? { content: [] })).toContain("on already");

        // 3. `hub_request_access` for an on-request server returns `pending_approval` with `call_id`
        const reqPending = yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            tool: "hub_request_access",
            arguments: { resource: "onreq", reason: "need it" },
          })).structuredContent,
        );
        expect(reqPending.status).toBe("pending_approval");

        // 4. Non-destructive `hub_apply` returns `running` with `call_id`
        const applyNonDestructive = yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            tool: "hub_apply",
            arguments: { changes: [{ op: "tag", id: "alpha", add: ["bg-tag"] }] },
          })).structuredContent,
        );
        expect(applyNonDestructive.status).toBe("running");
        yield* waitForCallStatus(client, applyNonDestructive.call_id, "completed");

        // 5. Destructive `hub_apply` returns `pending_approval` with `call_id`
        const applyDestructive = yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            tool: "hub_apply",
            arguments: { changes: [{ op: "delete_resource", id: "del-start" }] },
          })).structuredContent,
        );
        expect(applyDestructive.status).toBe("pending_approval");

        // 6. Already-approved destructive `hub_apply` STILL returns `running` with `call_id` (not inline result!)
        const apv = (yield* approvals.list(member)).find((a) => a.tool === "hub_apply" && a.status === "pending");
        expect(apv).toBeDefined();
        if (apv !== undefined) {
          yield* accessGrants.decide(member, apv.id, { approve: true });
        }
        yield* waitForCallStatus(client, applyDestructive.call_id, "completed");

        // 7. `hub_edit_skill` (create) returns `running` with `call_id`
        const editSkill = yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            tool: "hub_edit_skill",
            arguments: {
              action: "create",
              source_id: "local-bg",
              source_name: "Local BG",
              skill: "demo-skill",
              description: "Demo skill",
            },
          })).structuredContent,
        );
        expect(editSkill.status).toBe("running");
        yield* waitForCallStatus(client, editSkill.call_id, "completed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("hub_call_wait supports all, any, at_least, fail_fast, and timeout_seconds", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("wait-modes");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const c1 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "w1" } }))
            .structuredContent,
        )).call_id;
        const c2 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "w2" } }))
            .structuredContent,
        )).call_id;
        const c3 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "w3" } }))
            .structuredContent,
        )).call_id;

        // `any` returns as soon as c1 settles
        const anyFiber = yield* Effect.forkChild(
          client.callTool("hub_call_wait", { call_ids: [c1, c2, c3], mode: "any" }, { timeout: callTimeout }),
        );
        yield* slow.release("w1");
        const anyResult = yield* decodeWait((yield* Fiber.join(anyFiber)).structuredContent);
        expect(anyResult.timed_out).toBe(false);
        expect(anyResult.calls.map((c) => c.status)).toEqual(["completed", "running", "running"]);

        // `at_least` count=2 returns once c2 settles
        const atLeastFiber = yield* Effect.forkChild(
          client.callTool(
            "hub_call_wait",
            { call_ids: [c1, c2, c3], mode: "at_least", count: 2 },
            { timeout: callTimeout },
          ),
        );
        yield* slow.release("w2");
        const atLeastResult = yield* decodeWait((yield* Fiber.join(atLeastFiber)).structuredContent);
        expect(atLeastResult.timed_out).toBe(false);
        expect(atLeastResult.calls.filter((c) => c.status === "completed")).toHaveLength(2);

        // `fail_fast` returns immediately when one call is denied while c3 is still running
        const c4 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            server: "alpha",
            tool: "echo",
            arguments: { text: "ff" },
          })).structuredContent,
        )).call_id;
        const ffFiber = yield* Effect.forkChild(
          client.callTool(
            "hub_call_wait",
            { call_ids: [c3, c4], mode: "all", fail_fast: true },
            { timeout: callTimeout },
          ),
        );
        const apv = (yield* approvals.list(member)).find((a) => a.status === "pending");
        if (apv !== undefined) {
          yield* accessGrants.decide(member, apv.id, { approve: false });
        }
        const ffResult = yield* decodeWait((yield* Fiber.join(ffFiber)).structuredContent);
        expect(ffResult.timed_out).toBe(false);
        expect(ffResult.calls.map((c) => c.status)).toEqual(["running", "denied"]);

        // `timeout_seconds` returns `timed_out: true` with current states
        const waitEntered = yield* Deferred.make<void>();
        const timeoutFiber = yield* Effect.forkChild(
          client.callTool(
            "hub_call_wait",
            { call_ids: [c3], timeout_seconds: 2 },
            { timeout: callTimeout, onProgress: () => Effect.asVoid(Deferred.succeed(waitEntered, undefined)) },
          ),
        );
        yield* Deferred.await(waitEntered);
        yield* TestClock.adjust("3 seconds");
        const timeoutResult = yield* decodeWait((yield* Fiber.join(timeoutFiber)).structuredContent);
        expect(timeoutResult.timed_out).toBe(true);
        expect(timeoutResult.calls[0]?.status).toBe("running");

        yield* slow.release("w3");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("hub_call_list filters by status and enforces strict per-session and per-user ownership", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const org = { id: "org-own", name: "Own", role: "owner" as const };
        const alice = yield* TestServer.harness("own-alice", { organization: org });
        const bob = yield* TestServer.harness("own-bob", { organization: org });
        yield* addMcpServer(alice.membership, alice.userId, "slow", `${slow.origin}/up/slow/mcp`);

        const aliceA = yield* TestServer.connect(alice.secret, { launch: "launch-a" });
        const aliceB = yield* TestServer.connect(alice.secret, { launch: "launch-b" });
        const bobClient = yield* TestServer.connect(bob.secret, { launch: "launch-a" });

        const c1 = (yield* decodeDetached(
          (yield* aliceA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "o1" } }))
            .structuredContent,
        )).call_id;
        const c2 = (yield* decodeDetached(
          (yield* aliceA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "o2" } }))
            .structuredContent,
        )).call_id;
        yield* slow.release("o1");
        yield* waitForCallStatus(aliceA, c1, "completed");

        const runningList = yield* decodeList(
          (yield* aliceA.callTool("hub_call_list", { status: "running" })).structuredContent,
        );
        expect(runningList.calls.map((c) => c.call_id)).toEqual([c2]);

        // Different launch of same user cannot list, read, wait, or watch
        expect((yield* decodeList((yield* aliceB.callTool("hub_call_list", {})).structuredContent)).calls).toEqual([]);
        expect((yield* aliceB.callTool("hub_call_status", { call_id: c1 }).pipe(Effect.flip)).message).toContain(
          "No background call",
        );
        expect((yield* aliceB.callTool("hub_call_wait", { call_ids: [c1] }).pipe(Effect.flip)).message).toContain(
          "No background call",
        );
        expect(
          (yield* aliceB
            .callTool("hub_call_watch", { call_id: c1, callback_url: "https://hooks.example.com/x" })
            .pipe(Effect.flip)).message,
        ).toContain("No background call");

        // Different user cannot list or read
        expect((yield* decodeList((yield* bobClient.callTool("hub_call_list", {})).structuredContent)).calls).toEqual(
          [],
        );
        expect((yield* bobClient.callTool("hub_call_status", { call_id: c1 }).pipe(Effect.flip)).message).toContain(
          "No background call",
        );

        yield* slow.release("o2");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );
});

describe("background calls: hub_call_watch, webhooks, and SSRF protection", () => {
  it.effect("delivers HMAC-SHA256 signed webhooks with signing_key and fires immediately for settled calls", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { userId, membership, secret } = yield* TestServer.harness("wh-sign");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "signed" } }))
            .structuredContent,
        )).call_id;

        const signingKey = "whsec-super-signing-key";
        const watchReg = yield* decodeWatch(
          (yield* client.callTool("hub_call_watch", {
            call_id: callId,
            callback_url: "https://hooks.example.com/signed",
            signing_key: signingKey,
          })).structuredContent,
        );
        expect(watchReg).toMatchObject({ call_id: callId, status: "pending" });

        const [watchRow] = yield* sql<{ sealed_secret: Uint8Array }>`
          SELECT sealed_secret FROM background_call_watches WHERE id = ${watchReg.watch_id}
        `;
        expect(new TextDecoder().decode(watchRow?.sealed_secret)).not.toContain(signingKey);

        yield* slow.release("signed");
        const delivered = yield* waitForWebhooks(boundary, 1);
        const hook = delivered[0];
        expect(hook?.url).toBe("https://hooks.example.com/signed");
        expect(hook?.payload).toMatchObject({
          call_id: callId,
          server: "slow",
          tool: "work",
          status: "completed",
          result: { content: [{ type: "text", text: "done: signed" }] },
        });
        expect(yield* verifyHmacSha256(signingKey, hook?.rawBody ?? "", hook?.signature ?? null)).toBe(true);
        expect(yield* verifyHmacSha256("wrong-key", hook?.rawBody ?? "", hook?.signature ?? null)).toBe(false);

        // Already-settled call POSTs immediately
        yield* client.callTool("hub_call_watch", {
          call_id: callId,
          callback_url: "https://hooks.example.com/already-done",
        });
        const afterImmediate = yield* waitForWebhooks(boundary, 2);
        expect(afterImmediate[1]?.url).toBe("https://hooks.example.com/already-done");
        expect(afterImmediate[1]?.signature).toBeNull();
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("retries failed webhook deliveries with exponential backoff and marks failed after exhaustion", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("wh-retry");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "retry" } }))
            .structuredContent,
        )).call_id;
        yield* slow.release("retry");
        yield* waitForCallStatus(client, callId, "completed");

        yield* Ref.set(boundary.responder, (url, attempt) => {
          if (url.endsWith("/flaky")) {
            return attempt < 3 ? new Response("err", { status: 500 }) : new Response("ok", { status: 200 });
          }
          if (url.endsWith("/always-down")) {
            return new Response("down", { status: 503 });
          }
          return new Response("ok", { status: 200 });
        });

        yield* client.callTool("hub_call_watch", { call_id: callId, callback_url: "https://hooks.example.com/flaky" });
        yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/flaky", 1);
        yield* TestClock.adjust("5 seconds");
        yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/flaky", 2);
        yield* TestClock.adjust("15 seconds");
        const flaky = yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/flaky", 3);
        expect(flaky).toMatchObject({ status: "delivered", attempts: 3, last_status_code: 200 });

        yield* client.callTool("hub_call_watch", {
          call_id: callId,
          callback_url: "https://hooks.example.com/always-down",
        });
        yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/always-down", 1);
        for (const [index, delay] of BackgroundCalls.webhookRetryDelays.entries()) {
          yield* TestClock.adjust(delay);
          yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/always-down", index + 2);
        }
        const down = yield* waitForWatchAttempts(
          client,
          callId,
          "https://hooks.example.com/always-down",
          BackgroundCalls.webhookRetryDelays.length + 1,
        );
        expect(down).toMatchObject({
          status: "failed",
          attempts: BackgroundCalls.webhookRetryDelays.length + 1,
          last_status_code: 503,
        });
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses non-HTTPS, internal, unresolvable, and HTTP-redirect callback URLs with generic transport errors",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

        yield* Effect.gen(function* () {
          const { userId, membership, secret } = yield* TestServer.harness("wh-ssrf");
          yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
          const client = yield* TestServer.connect(secret);

          const callId = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "ssrf" } }))
              .structuredContent,
          )).call_id;

          for (const badUrl of [
            "http://hooks.example.com/plain",
            "https://127.0.0.1/cb",
            "https://localhost/cb",
            "https://10.0.0.5/cb",
            "https://169.254.169.254/latest",
            "https://[::1]/cb",
            "https://internal.example.com/cb",
            "https://metadata.example.com/cb",
            "https://nxdomain.example.com/cb",
          ]) {
            const err = yield* client
              .callTool("hub_call_watch", { call_id: callId, callback_url: badUrl })
              .pipe(Effect.flip);
            expect(err.message).toMatch(/https|refused/i);
            expect(err.message).not.toContain("127.0.0.1");
            expect(err.message).not.toContain("169.254.169.254");
          }

          // Delivery-time DNS rebinding and HTTP redirects are blocked and collapse to a generic transport error
          // (no blind SSRF oracle in `last_error`).
          yield* client.callTool("hub_call_watch", {
            call_id: callId,
            callback_url: "https://rebind.example.com/cb",
          });
          yield* Ref.set(boundary.responder, (url) =>
            url.endsWith("/redirect-http")
              ? new Response(null, { status: 302, headers: { location: "http://hooks.example.com/leaked" } })
              : new Response("ok", { status: 200 }),
          );
          yield* boundary.setRebindTarget("127.0.0.1");
          yield* slow.release("ssrf");
          yield* waitForCallStatus(client, callId, "completed");

          const rebindWatch = yield* waitForWatchAttempts(client, callId, "https://rebind.example.com/cb", 1);
          expect(rebindWatch.last_status_code).toBeNull();
          expect(rebindWatch.last_error).toBe(BackgroundCalls.webhookDeliveryFailedMessage);
          expect(yield* Ref.get(boundary.received)).toEqual([]);

          yield* client.callTool("hub_call_watch", {
            call_id: callId,
            callback_url: "https://redirect.example.com/redirect-http",
          });
          const redirectWatch = yield* waitForWatchAttempts(
            client,
            callId,
            "https://redirect.example.com/redirect-http",
            1,
          );
          expect(redirectWatch.last_status_code).toBeNull();
          expect(redirectWatch.last_error).toBe(BackgroundCalls.webhookDeliveryFailedMessage);
          expect((yield* Ref.get(boundary.received)).some((r) => r.url.startsWith("http://"))).toBe(false);
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect("pins DNS resolution at TCP connect time via Undici connect.lookup and refuses failed lookups", () =>
    Effect.gen(function* () {
      const hits = yield* Ref.make(0);
      const localRoute = HttpRouter.use((router) =>
        router.add(
          "*",
          "/secret-internal",
          Effect.andThen(
            Ref.update(hits, (n) => n + 1),
            Effect.succeed(HttpServerResponse.text("leaked")),
          ),
        ),
      );
      const localServer = yield* Layer.build(
        HttpRouter.serve(localRoute).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
      );
      const localOrigin = yield* HttpServer.addressFormattedWith((address) =>
        Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")),
      ).pipe(Effect.provide(localServer));
      const port = new URL(localOrigin).port;

      const lookupCount = yield* Ref.make(0);
      const rebindingDns = Layer.succeed(
        Dns.Dns,
        Dns.make({
          lookup: (hostname) => {
            const name = String(hostname).toLowerCase();
            if (name === "fail.test") {
              return Effect.fail(new Dns.DnsError({ reason: "NotFound", method: "lookup", hostname: name }));
            }
            if (name === "rebind-connect.test") {
              return Ref.modify(lookupCount, (n) => [n + 1, n + 1] as const).pipe(
                Effect.map((call) => (call === 1 ? [ip("93.184.216.34")] : [ip("127.0.0.1")])),
              );
            }
            return Effect.succeed([ip("127.0.0.1")]);
          },
        }),
      );

      yield* Effect.gen(function* () {
        const guard = yield* makeNetworkGuard({ networks: [], hosts: [] });
        const publicClient = yield* guard.makePublicClient();

        // 1. Pre-check succeeds on 1st lookup (93.184.216.34); connect-time lookup sees 127.0.0.1 and aborts before dialing.
        expect(Option.isNone(yield* guard.checkPublicHost("rebind-connect.test"))).toBe(true);
        const rebindErr = yield* publicClient
          .get(`http://rebind-connect.test:${port}/secret-internal`)
          .pipe(Effect.flip);
        expect(rebindErr).toBeDefined();
        expect(yield* Ref.get(hits)).toBe(0);

        // 2. DNS lookup failure fails closed (refused both at checkPublicHost and at connect time).
        expect(Option.isSome(yield* guard.checkPublicHost("fail.test"))).toBe(true);
        const dnsErr = yield* publicClient.get(`http://fail.test:${port}/secret-internal`).pipe(Effect.flip);
        expect(dnsErr).toBeDefined();
        expect(yield* Ref.get(hits)).toBe(0);
      }).pipe(Effect.provide(rebindingDns));
    }).pipe(Effect.scoped),
  );
});

describe("background calls: leases, limits, restart recovery, and cleanup", () => {
  it.effect(
    "keeps renewing leases when a new running call starts as the renewal loop wakes with zero active calls",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

        yield* Effect.gen(function* () {
          const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
          const { userId, membership, secret } = yield* TestServer.harness("lease-renew");
          yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
          const client = yield* TestServer.connect(secret);

          // Call 1 runs and completes before the first 10s lease tick, leaving active set empty when the tick wakes.
          const c1 = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "l1" } }))
              .structuredContent,
          )).call_id;
          yield* slow.release("l1");
          yield* waitForCallStatus(client, c1, "completed");

          // Advance past the 10s lease tick so the old renewal fiber atomically exits, then start Call 2.
          yield* TestClock.adjust("10 seconds");
          const c2 = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "l2" } }))
              .structuredContent,
          )).call_id;
          yield* slow.started("l2");

          // Advance 45 seconds (past the 30s leaseDuration) in 10s ticks: renewal loop must keep Call 2 alive.
          for (let tick = 0; tick < 5; tick++) {
            yield* TestClock.adjust("10 seconds");
            const sweep = yield* backgroundCalls.sweepOnce;
            expect(sweep.abandoned).toBe(0);
          }

          const stillRunning = yield* decodeDetail(
            (yield* client.callTool("hub_call_status", { call_id: c2 })).structuredContent,
          );
          expect(stillRunning.status).toBe("running");

          yield* slow.release("l2");
          const done = yield* waitForCallStatus(client, c2, "completed");
          expect(done.result).toEqual({ content: [{ type: "text", text: "done: l2" }] });
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect("enforces per-session, per-user, watch, stored-result, and webhook-body limits", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, {
          backgroundMaxConcurrentPerSession: 2,
          backgroundMaxConcurrentPerUser: 3,
          backgroundMaxWatchesPerCall: 2,
          backgroundMaxResultBytes: 2048,
          backgroundMaxWebhookBytes: 1024,
        }),
      );

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("limits");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const launchA = yield* TestServer.connect(secret, { launch: "la" });
        const launchB = yield* TestServer.connect(secret, { launch: "lb" });

        // 1. Per-session concurrent cap (2)
        const s1 = (yield* decodeDetached(
          (yield* launchA.callTool("hub_call_start", {
            server: "slow",
            tool: "work",
            arguments: { key: "big", size: 5000 },
          })).structuredContent,
        )).call_id;
        const s2 = (yield* decodeDetached(
          (yield* launchA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s2" } }))
            .structuredContent,
        )).call_id;
        const sessionCapErr = yield* launchA
          .callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s3" } })
          .pipe(Effect.flip);
        expect(sessionCapErr.message).toContain("limit of 2");

        // 2. Per-user concurrent cap across launches (3)
        const s3 = (yield* decodeDetached(
          (yield* launchB.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s3b" } }))
            .structuredContent,
        )).call_id;
        const userCapErr = yield* launchB
          .callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s4b" } })
          .pipe(Effect.flip);
        expect(userCapErr.message).toContain("limit of 3");

        // 3. Watches-per-call cap (2)
        yield* launchA.callTool("hub_call_watch", { call_id: s1, callback_url: "https://hooks.example.com/w1" });
        yield* launchA.callTool("hub_call_watch", { call_id: s1, callback_url: "https://hooks.example.com/w2" });
        const watchCapErr = yield* launchA
          .callTool("hub_call_watch", { call_id: s1, callback_url: "https://hooks.example.com/w3" })
          .pipe(Effect.flip);
        expect(watchCapErr.message).toContain("maximum of 2 watches");

        // 4. Oversized stored result (>2048B) and webhook body (>1024B) are truncated with clear markers
        yield* slow.release("big");
        const bigDone = yield* waitForCallStatus(launchA, s1, "completed");
        const storedText = textOf(bigDone.result ?? { content: [] });
        expect(storedText).toContain("[Truncated: tool result exceeded 2048 bytes]");
        const storedEncoded = yield* Schema.encodeEffect(Schema.fromJsonString(McpSchema.CallToolResult))(
          bigDone.result ?? { content: [] },
        );
        expect(new TextEncoder().encode(storedEncoded).byteLength).toBeLessThanOrEqual(2048);

        const hooks = yield* waitForWebhooks(boundary, 2);
        const firstHook = hooks[0];
        expect(firstHook).toBeDefined();
        expect(new TextEncoder().encode(firstHook?.rawBody ?? "").byteLength).toBeLessThanOrEqual(1024);
        expect(firstHook?.payload?.truncated).toBe(true);
        expect(textOf(firstHook?.payload?.result ?? { content: [] })).toContain("Truncated");

        yield* slow.release("s2");
        yield* slow.release("s3b");
        yield* waitForCallStatus(launchA, s2, "completed");
        yield* waitForCallStatus(launchB, s3, "completed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "survives restart for pending_approval, fails running calls without re-running them, and cleans up after retention",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const dbCtx = yield* Layer.build(TestDatabase.layer);
        const sharedDb = Layer.succeed(SqlClient.SqlClient, yield* Effect.provide(SqlClient.SqlClient, dbCtx));
        const upstreamsCtx = yield* Layer.build(FakeUpstreams.layer);
        const upstreamsOrigin = yield* Effect.provide(FakeUpstreams.Origin, upstreamsCtx);

        let tokenSecret = "";
        let runningCallId = BackgroundCallStore.CallId.make("cal_placeholder");
        let pendingCallId = BackgroundCallStore.CallId.make("cal_placeholder");
        let pendingApprovalId: Approval.ApprovalId | undefined;
        let ownerMember: { readonly userId: Session.UserId; readonly membership: Session.Membership } | undefined;

        // First server process
        const firstScope = yield* Scope.make();
        const firstServer = yield* Layer.buildWithScope(buildServer(sharedDb, boundary), firstScope);
        yield* Effect.gen(function* () {
          const approvals = yield* Approvals.Approvals;
          const { userId, membership, secret } = yield* TestServer.harness("restart");
          tokenSecret = secret;
          ownerMember = { userId, membership };
          yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
          yield* addMcpServer(membership, userId, "alpha", `${upstreamsOrigin}/up/alpha/mcp`, {
            policy: { default: "ask", tools: {} },
          });
          const client = yield* TestServer.connect(secret);

          runningCallId = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", {
              server: "slow",
              tool: "work",
              arguments: { key: "in-flight" },
            })).structuredContent,
          )).call_id;
          yield* slow.started("in-flight");
          yield* client.callTool("hub_call_watch", {
            call_id: runningCallId,
            callback_url: "https://hooks.example.com/abandoned",
          });

          pendingCallId = (yield* decodeDetached(
            (yield* client.callTool("alpha__echo", { text: "after-restart" })).structuredContent,
          )).call_id;
          yield* client.callTool("hub_call_watch", {
            call_id: pendingCallId,
            callback_url: "https://hooks.example.com/survived",
          });
          pendingApprovalId = (yield* approvals.list({ userId, membership })).find(
            (a) => a.status === "pending" && a.tool === "echo",
          )?.id;
        }).pipe(Effect.provide(firstServer));

        // Shut down first server cleanly -> in-flight `running` call fails with restart error
        yield* Scope.close(firstScope, Exit.void);

        // Start second server process on the SAME database
        const secondServer = yield* Layer.build(buildServer(sharedDb, boundary));
        yield* Effect.gen(function* () {
          const accessGrants = yield* AccessGrants.AccessGrants;
          const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
          const sql = yield* SqlClient.SqlClient;
          const client = yield* TestServer.connect(tokenSecret);

          const abandoned = yield* decodeDetail(
            (yield* client.callTool("hub_call_status", { call_id: runningCallId })).structuredContent,
          );
          expect(abandoned.status).toBe("failed");
          expect(abandoned.error).toContain("restarted");
          expect(yield* slow.invocations("in-flight")).toBe(1);

          // Pending approval call survived restart and executes once approved
          const stillPending = yield* decodeDetail(
            (yield* client.callTool("hub_call_status", { call_id: pendingCallId })).structuredContent,
          );
          expect(stillPending.status).toBe("pending_approval");
          if (ownerMember !== undefined && pendingApprovalId !== undefined) {
            yield* accessGrants.decide(ownerMember, pendingApprovalId, { approve: true });
          }
          const survived = yield* waitForCallStatus(client, pendingCallId, "completed");
          expect(survived.result).toMatchObject({ content: [{ type: "text", text: "alpha: after-restart" }] });

          const hooks = yield* waitForWebhooks(boundary, 2);
          expect(hooks.map((h) => h.payload?.status ?? "").toSorted((a, b) => a.localeCompare(b))).toEqual([
            "completed",
            "failed",
          ]);

          // Simulate ungraceful crash: a `running` call with an expired lease fails on sweep
          const crashedId = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", {
              server: "slow",
              tool: "work",
              arguments: { key: "crashed" },
            })).structuredContent,
          )).call_id;
          const expiredLeaseAt = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { minutes: 1 }));
          yield* sql`
            UPDATE background_calls
            SET owner_instance_id = 'cal_dead_instance', lease_expires_at = ${expiredLeaseAt}
            WHERE id = ${crashedId}
          `;
          const sweep = yield* backgroundCalls.sweepOnce;
          expect(sweep.abandoned).toBe(1);
          const crashed = yield* decodeDetail(
            (yield* client.callTool("hub_call_status", { call_id: crashedId })).structuredContent,
          );
          expect(crashed.status).toBe("failed");
          expect(crashed.error).toContain("restarted");

          // Retention cleanup deletes settled calls older than `backgroundCallRetention`
          const cleanup = yield* makeCleanup({
            auditRetention: Duration.days(90),
            backgroundCallRetention: Duration.days(7),
            blobGrace: Duration.days(1),
          });
          const oldSettledAt = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { days: 8 }));
          yield* sql`
            UPDATE background_calls
            SET settled_at = ${oldSettledAt}
            WHERE id = ${runningCallId}
          `;
          const swept = yield* cleanup.runOnce;
          expect(swept?.backgroundCalls).toBe(1);
          expect(
            (yield* client.callTool("hub_call_status", { call_id: runningCallId }).pipe(Effect.flip)).message,
          ).toContain("No background call");

          yield* slow.release("in-flight");
          yield* slow.release("crashed");
        }).pipe(Effect.provide(secondServer));
      }).pipe(Effect.scoped),
  );
});
