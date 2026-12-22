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
import * as Base64 from "effect/encoding/Base64";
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
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as AccessGrants from "../src/AccessGrants.ts";
import * as Approvals from "../src/Approvals.ts";
import { AuthLive } from "../src/AuthLive.ts";
import { AuthConfigTest } from "../src/AuthConfigTest.ts";
import * as BackgroundCalls from "../src/BackgroundCalls.ts";
import { makeBackgroundCalls } from "../src/BackgroundCallsLive.ts";
import * as BackgroundCallStore from "../src/BackgroundCallStore.ts";
import * as BackgroundCallWorker from "../src/BackgroundCallWorker.ts";
import { makeBackgroundCallWorker } from "../src/BackgroundCallWorkerLive.ts";
import { BlobStoreLive } from "../src/BlobStoreLive.ts";
import * as Cleanup from "../src/Cleanup.ts";
import { makeCleanup } from "../src/CleanupLive.ts";
import * as Configuration from "../src/Configuration.ts";
import * as Database from "../src/Database.ts";
import { EventBusTest } from "../src/EventBusTest.ts";
import * as McpContexts from "../src/McpContexts.ts";
import * as NetworkGuard from "../src/NetworkGuard.ts";
import { makeCheckedLookup, makeNetworkGuard, wrapPublicHttpClient } from "../src/NetworkGuardLive.ts";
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
  readonly webhookId: string | null;
  readonly webhookTimestamp: string | null;
  readonly webhookSignature: string | null;
  readonly legacyHubSignature: string | null;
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
          const webhookId = Option.getOrNull(Headers.get(request.headers, "webhook-id"));
          const webhookTimestamp = Option.getOrNull(Headers.get(request.headers, "webhook-timestamp"));
          const webhookSignature = Option.getOrNull(Headers.get(request.headers, "webhook-signature"));
          const legacyHubSignature = Option.getOrNull(Headers.get(request.headers, "x-hub-signature-256"));
          const attemptIndex = yield* Ref.modify(attemptsByUrl, (map) => {
            const next = (map.get(url.href) ?? 0) + 1;
            return [next, new Map(map).set(url.href, next)] as const;
          });
          yield* Ref.update(received, (all) => [
            ...all,
            { url: url.href, rawBody, payload, webhookId, webhookTimestamp, webhookSignature, legacyHubSignature },
          ]);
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

  // Routes synthetic `*.example.com` webhook deliveries to the in-memory receiver while reusing `wrapPublicHttpClient`
  // and `realGuard.checkPublicHost` (real `makePublicClient` SSRF behaviour is tested separately with a fake DNS layer).
  const layerNetworkGuard = Layer.effect(
    NetworkGuard.NetworkGuard,
    Effect.gen(function* () {
      const allowed = Result.getOrThrow(NetworkGuard.parseAllowed(["127.0.0.0/8"]));
      const realGuard = yield* makeNetworkGuard(allowed);
      const fakeHttp = yield* HttpClient.HttpClient;
      const dnsCheckedFake = HttpClient.transform(fakeHttp, (response, request) =>
        Effect.gen(function* () {
          const refusal = yield* realGuard.checkPublicHost(new URL(request.url).hostname);
          if (Option.isSome(refusal)) {
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: refusal.value }),
            });
          }
          return yield* response;
        }),
      );
      return NetworkGuard.NetworkGuard.of({
        ...realGuard,
        makePublicClient: (options) => Effect.succeed(wrapPublicHttpClient(dnsCheckedFake, options)),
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
    name: `Enable ${id}`,
    owner: Rule.Owner.cases.Org.make({}),
    [Rule.listOf[options.action ?? "add"]]: [Bundle.Item.cases.Resource.make({ resourceId: rid(id) })],
    mode: "default",
  });
});

const computeStandardWebhookSignature = (
  rawKeyBytes: Uint8Array,
  webhookId: string,
  webhookTimestamp: string,
  rawBody: string,
) =>
  Effect.gen(function* () {
    const mac = yield* Mac.Mac;
    const encoder = new TextEncoder();
    const key = yield* Mac.key(Mac.hmacSha256, rawKeyBytes);
    const signedBytes = encoder.encode(`${webhookId}.${webhookTimestamp}.${rawBody}`);
    return `v1,${Base64.encode(yield* mac.sign(key, signedBytes))}`;
  }).pipe(Effect.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))));

// Delivery crosses real I/O (PGlite, the fake receiver), which `yieldNow` alone can outrun on a
// slow runner; a live-clock sleep lets it progress and isn't affected by the TestClock.
const pollPause = TestClock.withLive(Effect.sleep("10 millis"));

const waitForWebhooks = (boundary: FakeWebhookReceiver, count: number) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt++) {
      const items = yield* Ref.get(boundary.received);
      if (items.length >= count) {
        return items;
      }
      yield* pollPause;
    }
    return yield* Effect.die(`Expected ${count} webhooks, got ${(yield* Ref.get(boundary.received)).length}`);
  });

const dualStackCheck = (hostname: string) =>
  hostname === "dual.test"
    ? Effect.succeed([ip("93.184.216.34"), ip("2001:4860:4860::8888")] as const)
    : Effect.fail(new NetworkGuard.HostRefused({ reason: `${hostname} refused` }));

const fakeDbError = (operation: string, reason: string) =>
  new Database.DatabaseError({
    operation,
    cause: new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: new Error(reason) }) }),
  });

const makeCustomBgLayer = (serverConfig: Partial<ServerConfig.ServerConfig["Service"]> = {}) =>
  Layer.mergeAll(
    AuthConfigTest(),
    ServerConfigTest({ version: "1.2.3", ...serverConfig }),
    SecureRandom.layerWebCrypto,
    Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
  );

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
      yield* pollPause;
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
      yield* pollPause;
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
        const detached = yield* decodeDetached(
          Predicate.isTagged(detachedAnswer, "InputRequired") ? undefined : detachedAnswer.structuredContent,
        );
        expect(yield* Ref.get(progressMessages)).toEqual(["before-detach"]);
        expect(yield* Ref.get(logMessages)).toEqual(["log-before"]);

        const contexts = yield* McpContexts.McpContexts;
        const contextId = yield* contexts.ensure({
          userId,
          clientId,
          apiTokenId: tokenId,
          oauthClientId: null,
          launch: null,
        });
        yield* Deferred.succeed(release, undefined);
        const waited = yield* backgroundCalls.wait({
          owner: { userId, contextId },
          callIds: [detached.call_id],
          mode: "all",
          failFast: false,
          timeoutSeconds: 5,
        });
        expect(waited.timed_out).toBe(false);
        expect(waited.calls[0]?.status).toBe("completed");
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

  it.effect("settles a denied pending_approval call as denied", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("approvals-denied");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const deniedDetached = yield* decodeDetached(
          (yield* client.callTool("alpha__echo", { text: "deny-me" })).structuredContent,
        );
        const denyApproval = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
        expect(denyApproval).toBeDefined();
        if (denyApproval !== undefined) {
          yield* accessGrants.decide(member, denyApproval.id, { approve: false });
        }
        const deniedDetail = yield* waitForCallStatus(client, deniedDetached.call_id, "denied");
        expect(deniedDetail.error).toContain("denied");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("settles an approved upstream call that returns an error as failed", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const accessGrants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("approvals-failed");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const failDetached = yield* decodeDetached(
          (yield* client.callTool("slow__work", { key: "fail-k", fail: true })).structuredContent,
        );
        const failApproval = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "work");
        expect(failApproval).toBeDefined();
        if (failApproval !== undefined) {
          yield* accessGrants.decide(member, failApproval.id, { approve: true });
        }
        yield* slow.release("fail-k");
        const failedDetail = yield* waitForCallStatus(client, failDetached.call_id, "failed");
        expect(failedDetail.result?.isError).toBe(true);
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("settles an approved deferred hub_request_access call as completed", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("approvals-access");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "onreq", `${upstreams}/up/beta/mcp`, { action: "request" });
        const client = yield* TestServer.connect(secret);

        const accessDetached = yield* decodeDetached(
          (yield* client.callTool("hub_request_access", { resource: "onreq", reason: "need beta" })).structuredContent,
        );
        expect(accessDetached).toMatchObject({ status: "pending_approval", tool: "hub_request_access" });
        const accessApproval = (yield* approvals.list(member)).find(
          (a) => a.status === "pending" && a.kind === "access",
        );
        expect(accessApproval).toBeDefined();
        if (accessApproval !== undefined) {
          yield* accessGrants.decide(member, accessApproval.id, { approve: true, grant: "session" });
        }
        const accessDone = yield* waitForCallStatus(client, accessDetached.call_id, "completed");
        expect(accessDone.result).toBeDefined();
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("expires an unanswered pending_approval call after 15 minutes and fires its watch", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const { userId, membership, secret } = yield* TestServer.harness("approvals-expired");
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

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

  it.effect("reconcile settles a denied approval past expires_at as denied rather than expired", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* BackgroundCallWorker.BackgroundCallWorker;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("reconcile-order");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const detached = yield* decodeDetached(
          (yield* client.callTool("alpha__echo", { text: "denied-near-expiry" })).structuredContent,
        );
        const apv = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
        expect(apv).toBeDefined();
        if (apv === undefined) {
          return;
        }

        // Unlike `approved`, `expirePending` does not skip `denied` rows — so `reconcile` MUST process decided
        // approvals before running `sweepOnce`, otherwise this call settles as `expired` instead of `denied`.
        const now = yield* DateTime.now;
        const decidedAt = DateTime.toDateUtc(now);
        const pastCallExpiry = DateTime.toDateUtc(DateTime.subtract(now, { minutes: 1 }));
        yield* sql`
          UPDATE approvals SET status = 'denied', decided_at = ${decidedAt} WHERE id = ${apv.id}
        `;
        yield* sql`
          UPDATE background_calls SET expires_at = ${pastCallExpiry} WHERE id = ${detached.call_id}
        `;

        yield* worker.reconcile;
        const settled = yield* decodeDetail(
          (yield* client.callTool("hub_call_status", { call_id: detached.call_id })).structuredContent,
        );
        expect(settled.status).toBe("denied");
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
            arguments: { changes: [{ op: "label", id: "alpha", add: ["bg-label"] }] },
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

  it.effect("hub_call_wait with mode=any returns as soon as any call settles", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("wait-any");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const c1 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wa1" } }))
            .structuredContent,
        )).call_id;
        const c2 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wa2" } }))
            .structuredContent,
        )).call_id;

        const anyFiber = yield* Effect.forkChild(
          client.callTool("hub_call_wait", { call_ids: [c1, c2], mode: "any" }, { timeout: callTimeout }),
        );
        yield* slow.release("wa1");
        const anyResult = yield* decodeWait((yield* Fiber.join(anyFiber)).structuredContent);
        expect(anyResult.timed_out).toBe(false);
        expect(anyResult.calls.map((c) => c.status)).toEqual(["completed", "running"]);

        yield* slow.release("wa2");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("hub_call_wait with mode=at_least returns once count calls settle", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("wait-at-least");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const c1 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wl1" } }))
            .structuredContent,
        )).call_id;
        const c2 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wl2" } }))
            .structuredContent,
        )).call_id;
        const c3 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wl3" } }))
            .structuredContent,
        )).call_id;

        const atLeastFiber = yield* Effect.forkChild(
          client.callTool(
            "hub_call_wait",
            { call_ids: [c1, c2, c3], mode: "at_least", count: 2 },
            { timeout: callTimeout },
          ),
        );
        yield* slow.release("wl1");
        yield* slow.release("wl2");
        const atLeastResult = yield* decodeWait((yield* Fiber.join(atLeastFiber)).structuredContent);
        expect(atLeastResult.timed_out).toBe(false);
        expect(atLeastResult.calls.filter((c) => c.status === "completed")).toHaveLength(2);
        expect(atLeastResult.calls.filter((c) => c.status === "running")).toHaveLength(1);

        yield* slow.release("wl3");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("hub_call_wait with fail_fast returns immediately when any call is denied", () =>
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
        const { userId, membership, secret } = yield* TestServer.harness("wait-fail-fast");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const running = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wff" } }))
            .structuredContent,
        )).call_id;
        const pending = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            server: "alpha",
            tool: "echo",
            arguments: { text: "ff" },
          })).structuredContent,
        )).call_id;

        const ffFiber = yield* Effect.forkChild(
          client.callTool(
            "hub_call_wait",
            { call_ids: [running, pending], mode: "all", fail_fast: true },
            { timeout: callTimeout },
          ),
        );
        const apv = (yield* approvals.list(member)).find((a) => a.status === "pending");
        expect(apv).toBeDefined();
        if (apv !== undefined) {
          yield* accessGrants.decide(member, apv.id, { approve: false });
        }
        const ffResult = yield* decodeWait((yield* Fiber.join(ffFiber)).structuredContent);
        expect(ffResult.timed_out).toBe(false);
        expect(ffResult.calls.map((c) => c.status)).toEqual(["running", "denied"]);

        yield* slow.release("wff");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("hub_call_wait with timeout_seconds returns timed_out=true with current states", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("wait-timeout");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const c1 = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wt1" } }))
            .structuredContent,
        )).call_id;

        const waitEntered = yield* Deferred.make<void>();
        const timeoutFiber = yield* Effect.forkChild(
          client.callTool(
            "hub_call_wait",
            { call_ids: [c1], timeout_seconds: 2 },
            { timeout: callTimeout, onProgress: () => Effect.asVoid(Deferred.succeed(waitEntered, undefined)) },
          ),
        );
        yield* Deferred.await(waitEntered);
        yield* TestClock.adjust("3 seconds");
        const timeoutResult = yield* decodeWait((yield* Fiber.join(timeoutFiber)).structuredContent);
        expect(timeoutResult.timed_out).toBe(true);
        expect(timeoutResult.calls[0]?.status).toBe("running");

        yield* slow.release("wt1");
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
  it.effect("delivers Standard Webhooks signed POSTs with webhook-id, webhook-timestamp, and webhook-signature", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_750);
        const sql = yield* SqlClient.SqlClient;
        const { userId, membership, secret } = yield* TestServer.harness("wh-sign");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "signed" } }))
            .structuredContent,
        )).call_id;

        const rawKeyBytes = new Uint8Array([
          0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10, 0x90, 0xa1,
          0xb2, 0xc3, 0xd4, 0xe5, 0xf6, 0x07,
        ]);
        const signingKey = `whsec_${Base64.encode(rawKeyBytes)}`;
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
        expect(hook?.legacyHubSignature).toBeNull();
        expect(hook?.webhookId).toBe(`msg_${watchReg.watch_id}`);
        expect(hook?.webhookTimestamp).toBe("1700000000");

        const expectedSig = yield* computeStandardWebhookSignature(
          rawKeyBytes,
          hook?.webhookId ?? "",
          hook?.webhookTimestamp ?? "",
          hook?.rawBody ?? "",
        );
        expect(hook?.webhookSignature).toBe(expectedSig);

        const utf8KeySig = yield* computeStandardWebhookSignature(
          new TextEncoder().encode(signingKey),
          hook?.webhookId ?? "",
          hook?.webhookTimestamp ?? "",
          hook?.rawBody ?? "",
        );
        expect(hook?.webhookSignature).not.toBe(utf8KeySig);

        const wrongKeySig = yield* computeStandardWebhookSignature(
          new Uint8Array([1, 2, 3, 4]),
          hook?.webhookId ?? "",
          hook?.webhookTimestamp ?? "",
          hook?.rawBody ?? "",
        );
        expect(hook?.webhookSignature).not.toBe(wrongKeySig);
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "delivers unsigned webhooks immediately for settled calls with webhook-id and webhook-timestamp and omits webhook-signature",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(1_700_000_123_456);
          const { userId, membership, secret } = yield* TestServer.harness("wh-unsigned");
          yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
          const client = yield* TestServer.connect(secret);

          const callId = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "unsigned" } }))
              .structuredContent,
          )).call_id;
          yield* slow.release("unsigned");
          yield* waitForCallStatus(client, callId, "completed");

          const watchReg = yield* decodeWatch(
            (yield* client.callTool("hub_call_watch", {
              call_id: callId,
              callback_url: "https://hooks.example.com/already-done",
            })).structuredContent,
          );
          const delivered = yield* waitForWebhooks(boundary, 1);
          const hook = delivered[0];
          expect(hook?.url).toBe("https://hooks.example.com/already-done");
          expect(hook?.webhookId).toBe(`msg_${watchReg.watch_id}`);
          expect(hook?.webhookTimestamp).toBe("1700000123");
          expect(hook?.webhookSignature).toBeNull();
          expect(hook?.legacyHubSignature).toBeNull();
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect("accepts both whsec_<base64> and plain <base64> signing keys for the same underlying key bytes", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_500_000);
        const { userId, membership, secret } = yield* TestServer.harness("wh-key-formats");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "formats" } }))
            .structuredContent,
        )).call_id;
        yield* slow.release("formats");
        yield* waitForCallStatus(client, callId, "completed");

        const rawKeyBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x10, 0x20, 0x30, 0x40, 0x55, 0xaa, 0xff, 0x00]);
        const plainBase64 = Base64.encode(rawKeyBytes);
        const prefixedKey = `whsec_${plainBase64}`;

        const prefixedWatch = yield* decodeWatch(
          (yield* client.callTool("hub_call_watch", {
            call_id: callId,
            callback_url: "https://hooks.example.com/prefixed",
            signing_key: prefixedKey,
          })).structuredContent,
        );
        const plainWatch = yield* decodeWatch(
          (yield* client.callTool("hub_call_watch", {
            call_id: callId,
            callback_url: "https://hooks.example.com/plain",
            signing_key: plainBase64,
          })).structuredContent,
        );

        const hooks = yield* waitForWebhooks(boundary, 2);
        const prefixedHook = hooks.find((h) => h.url === "https://hooks.example.com/prefixed");
        const plainHook = hooks.find((h) => h.url === "https://hooks.example.com/plain");
        expect(prefixedHook?.webhookId).toBe(`msg_${prefixedWatch.watch_id}`);
        expect(plainHook?.webhookId).toBe(`msg_${plainWatch.watch_id}`);

        const expectedPrefixed = yield* computeStandardWebhookSignature(
          rawKeyBytes,
          prefixedHook?.webhookId ?? "",
          prefixedHook?.webhookTimestamp ?? "",
          prefixedHook?.rawBody ?? "",
        );
        const expectedPlain = yield* computeStandardWebhookSignature(
          rawKeyBytes,
          plainHook?.webhookId ?? "",
          plainHook?.webhookTimestamp ?? "",
          plainHook?.rawBody ?? "",
        );
        expect(prefixedHook?.webhookSignature).toBe(expectedPrefixed);
        expect(plainHook?.webhookSignature).toBe(expectedPlain);

        // Neither key was used as raw UTF-8 text.
        const utf8PlainSig = yield* computeStandardWebhookSignature(
          new TextEncoder().encode(plainBase64),
          plainHook?.webhookId ?? "",
          plainHook?.webhookTimestamp ?? "",
          plainHook?.rawBody ?? "",
        );
        expect(plainHook?.webhookSignature).not.toBe(utf8PlainSig);
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps webhook-id identical across retries while refreshing webhook-timestamp and webhook-signature", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { userId, membership, secret } = yield* TestServer.harness("wh-retry-sig");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "retry-sig" } }))
            .structuredContent,
        )).call_id;
        yield* slow.release("retry-sig");
        yield* waitForCallStatus(client, callId, "completed");

        yield* Ref.set(boundary.responder, (_url, attempt) =>
          attempt < 3 ? new Response("err", { status: 500 }) : new Response("ok", { status: 200 }),
        );

        const rawKeyBytes = new Uint8Array([0x0a, 0x1b, 0x2c, 0x3d, 0x4e, 0x5f, 0x60, 0x71, 0x82, 0x93, 0xa4, 0xb5]);
        const watchReg = yield* decodeWatch(
          (yield* client.callTool("hub_call_watch", {
            call_id: callId,
            callback_url: "https://hooks.example.com/flaky-signed",
            signing_key: `whsec_${Base64.encode(rawKeyBytes)}`,
          })).structuredContent,
        );

        yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/flaky-signed", 1);
        yield* TestClock.adjust("5 seconds");
        yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/flaky-signed", 2);
        yield* TestClock.adjust("15 seconds");
        const delivered = yield* waitForWatchAttempts(client, callId, "https://hooks.example.com/flaky-signed", 3);
        expect(delivered).toMatchObject({ status: "delivered", attempts: 3, last_status_code: 200 });

        const attempts = yield* waitForWebhooks(boundary, 3);
        expect(attempts.map((a) => a.webhookId)).toEqual([
          `msg_${watchReg.watch_id}`,
          `msg_${watchReg.watch_id}`,
          `msg_${watchReg.watch_id}`,
        ]);
        expect(attempts.map((a) => a.webhookTimestamp)).toEqual(["1700000000", "1700000005", "1700000020"]);
        expect(new Set(attempts.map((a) => a.webhookSignature)).size).toBe(3);

        for (const attempt of attempts) {
          expect(attempt.legacyHubSignature).toBeNull();
          const expected = yield* computeStandardWebhookSignature(
            rawKeyBytes,
            attempt.webhookId ?? "",
            attempt.webhookTimestamp ?? "",
            attempt.rawBody,
          );
          expect(attempt.webhookSignature).toBe(expected);
        }
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("rejects malformed signing_key values with InvalidWatch on hub_call_watch", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
        const contexts = yield* McpContexts.McpContexts;
        const sql = yield* SqlClient.SqlClient;
        const { userId, membership, clientId, tokenId, secret } = yield* TestServer.harness("wh-bad-key");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "bad-key" } }))
            .structuredContent,
        )).call_id;

        const contextId = yield* contexts.ensure({
          userId,
          clientId,
          apiTokenId: tokenId,
          oauthClientId: null,
          launch: null,
        });

        for (const badKey of [
          "",
          "whsec_",
          "whsec_not-valid-base64!",
          "plain-non-base64-text",
          "whsec_SGVsbG8",
          "whsec_SGVs\nbG8=",
          "whsec_SGVs-bG8=",
          "====",
        ]) {
          const toolErr = yield* client
            .callTool("hub_call_watch", {
              call_id: callId,
              callback_url: "https://hooks.example.com/bad-key",
              signing_key: badKey,
            })
            .pipe(Effect.flip);
          expect(toolErr.message).toMatch(/Standard Webhooks|whsec_<base64>/);

          const serviceErr = yield* backgroundCalls
            .watch(
              { userId, contextId },
              {
                callId,
                callbackUrl: "https://hooks.example.com/bad-key",
                signingKey: badKey,
              },
            )
            .pipe(Effect.flip);
          expect(serviceErr._tag).toBe("InvalidWatch");
          expect(serviceErr.message).toMatch(/Standard Webhooks|whsec_<base64>/);
        }

        const [countRow] = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM background_call_watches WHERE call_id = ${callId}
        `;
        expect(Number(countRow?.count)).toBe(0);

        yield* slow.release("bad-key");
        yield* waitForCallStatus(client, callId, "completed");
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

  it.effect("refuses bad callback URLs up front and hides blind-SSRF details in watch last_error", () =>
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
          "https://[::ffff:127.0.0.1]/cb",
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

        // Delivery-time transport failure collapses to a generic message (no blind SSRF oracle in `last_error`).
        yield* client.callTool("hub_call_watch", {
          call_id: callId,
          callback_url: "https://rebind.example.com/cb",
        });
        yield* boundary.setRebindTarget("127.0.0.1");
        yield* slow.release("ssrf");
        yield* waitForCallStatus(client, callId, "completed");

        const rebindWatch = yield* waitForWatchAttempts(client, callId, "https://rebind.example.com/cb", 1);
        expect(rebindWatch.last_status_code).toBeNull();
        expect(rebindWatch.last_error).toBe(BackgroundCalls.webhookDeliveryFailedMessage);
        expect(yield* Ref.get(boundary.received)).toEqual([]);
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("wrapPublicHttpClient refuses https-to-http redirects and redirects to internal IP literals", () =>
    Effect.gen(function* () {
      const seenUrls = yield* Ref.make<ReadonlyArray<string>>([]);
      const fakeBase = HttpClient.make((request) =>
        Effect.gen(function* () {
          yield* Ref.update(seenUrls, (urls) => [...urls, request.url]);
          if (request.url === "https://start.example/redir-302") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: 302, headers: { location: "http://victim.example/leaked" } }),
            );
          }
          if (request.url === "https://start.example/redir-307") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: 307, headers: { location: "http://victim.example/leaked-post" } }),
            );
          }
          if (request.url === "https://start.example/redir-ip") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: 302, headers: { location: "https://[::ffff:127.0.0.1]/secret" } }),
            );
          }
          return HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }));
        }),
      );
      const client = wrapPublicHttpClient(fakeBase, { httpsOnly: true });

      const err302 = yield* client.execute(HttpClientRequest.post("https://start.example/redir-302")).pipe(Effect.flip);
      expect(err302.message).toContain("https");

      const err307 = yield* client.execute(HttpClientRequest.post("https://start.example/redir-307")).pipe(Effect.flip);
      expect(err307.message).toContain("https");

      const errIp = yield* client.execute(HttpClientRequest.post("https://start.example/redir-ip")).pipe(Effect.flip);
      expect(errIp.message).toContain("not a public address");

      const requested = yield* Ref.get(seenUrls);
      expect(requested).toEqual([
        "https://start.example/redir-302",
        "https://start.example/redir-307",
        "https://start.example/redir-ip",
      ]);
    }),
  );

  it.effect("real makePublicClient refuses IPv4 literal URLs before dialing", () =>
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

      const emptyDns = Layer.succeed(
        Dns.Dns,
        Dns.make({
          lookup: (hostname) =>
            Effect.fail(new Dns.DnsError({ reason: "NotFound", method: "lookup", hostname: String(hostname) })),
        }),
      );

      yield* Effect.gen(function* () {
        const guard = yield* makeNetworkGuard({ networks: [], hosts: [] });
        const httpsClient = yield* guard.makePublicClient({ httpsOnly: true });
        const plainClient = yield* guard.makePublicClient();

        for (const url of [
          `https://127.0.0.1:${port}/secret-internal`,
          "https://10.0.0.1/cb",
          "https://169.254.169.254/latest/meta-data/",
          "https://172.16.0.1/cb",
          "https://192.168.1.1/cb",
          "https://0.0.0.0/cb",
        ]) {
          const err = yield* httpsClient.get(url).pipe(Effect.flip);
          expect(err.message).toContain("not a public address");
        }

        const localHttpErr = yield* plainClient.get(`http://127.0.0.1:${port}/secret-internal`).pipe(Effect.flip);
        expect(localHttpErr.message).toContain("not a public address");
        expect(yield* Ref.get(hits)).toBe(0);
      }).pipe(Effect.provide(emptyDns));
    }).pipe(Effect.scoped),
  );

  it.effect("real makePublicClient refuses IPv6 and IPv4-mapped literal URLs before dialing", () =>
    Effect.gen(function* () {
      const emptyDns = Layer.succeed(
        Dns.Dns,
        Dns.make({
          lookup: (hostname) =>
            Effect.fail(new Dns.DnsError({ reason: "NotFound", method: "lookup", hostname: String(hostname) })),
        }),
      );

      yield* Effect.gen(function* () {
        const guard = yield* makeNetworkGuard({ networks: [], hosts: [] });
        const httpsClient = yield* guard.makePublicClient({ httpsOnly: true });

        for (const url of [
          "https://[::1]/cb",
          "https://[::]/cb",
          "https://[fe80::1]/cb",
          "https://[fd00::1]/cb",
          "https://[::ffff:127.0.0.1]/cb",
          "https://[::ffff:10.0.0.1]/cb",
          "https://[::ffff:169.254.169.254]/cb",
          "https://[::ffff:7f00:1]/cb",
        ]) {
          const err = yield* httpsClient.get(url).pipe(Effect.flip);
          expect(err.message).toContain("not a public address");
        }
        const scopedErr = yield* httpsClient.get("https://[fe80::1%25lo0]/cb").pipe(Effect.flip);
        expect(scopedErr.message).toContain("Invalid URL");
      }).pipe(Effect.provide(emptyDns));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "real makePublicClient pins DNS at connect time via connect.lookup, refusing rebinding, mixed IPs, and lookup failures",
    () =>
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
              if (name === "mixed.test") {
                return Effect.succeed([ip("93.184.216.34"), ip("127.0.0.1")]);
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
          expect(rebindErr._tag).toBe("HttpClientError");
          expect(rebindErr.reason._tag).toBe("TransportError");
          expect(String(rebindErr.reason.cause)).toContain("not a public address");
          expect(yield* Ref.get(hits)).toBe(0);

          // 2. Mixed `[public, internal]` DNS answer is refused at connect time.
          const mixedErr = yield* publicClient.get(`http://mixed.test:${port}/secret-internal`).pipe(Effect.flip);
          expect(mixedErr._tag).toBe("HttpClientError");
          expect(mixedErr.reason._tag).toBe("TransportError");
          expect(String(mixedErr.reason.cause)).toContain("not a public address");
          expect(yield* Ref.get(hits)).toBe(0);

          // 3. DNS lookup failure fails closed (refused both at checkPublicHost and at connect time).
          expect(Option.isSome(yield* guard.checkPublicHost("fail.test"))).toBe(true);
          const dnsErr = yield* publicClient.get(`http://fail.test:${port}/secret-internal`).pipe(Effect.flip);
          expect(dnsErr._tag).toBe("HttpClientError");
          expect(dnsErr.reason._tag).toBe("TransportError");
          expect(String(dnsErr.reason.cause)).toContain("could not be resolved");
          expect(yield* Ref.get(hits)).toBe(0);
        }).pipe(Effect.provide(rebindingDns));
      }).pipe(Effect.scoped),
  );

  it.effect("makeCheckedLookup supports all=true, family filtering, all=false, and refuses errors", () =>
    Effect.gen(function* () {
      const runCallback = Effect.runCallbackWith(yield* Effect.context<never>());
      const lookup = makeCheckedLookup(dualStackCheck, runCallback);

      const invoke = (hostname: string, options?: { readonly all?: boolean; readonly family?: number }) =>
        Effect.callback<
          readonly [
            Error | null,
            string | Array<{ readonly address: string; readonly family: number }>,
            number | undefined,
          ]
        >((resume) => {
          lookup(hostname, options, (err, address, family) => {
            resume(Effect.succeed([err, address, family] as const));
          });
        });

      const [allErr, allAddresses] = yield* invoke("dual.test", { all: true });
      expect(allErr).toBeNull();
      expect(allAddresses).toEqual([
        { address: "93.184.216.34", family: 4 },
        { address: "2001:4860:4860::8888", family: 6 },
      ]);

      const [v4Err, v4Addresses] = yield* invoke("dual.test", { all: true, family: 4 });
      expect(v4Err).toBeNull();
      expect(v4Addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);

      const [singleErr, singleAddr, singleFamily] = yield* invoke("dual.test", { all: false });
      expect(singleErr).toBeNull();
      expect(singleAddr).toBe("93.184.216.34");
      expect(singleFamily).toBe(4);

      const [badErr, badAddrs] = yield* invoke("blocked.test", { all: true });
      expect(badErr?.message).toContain("blocked.test refused");
      expect(badAddrs).toEqual([]);
    }),
  );
});

describe("background calls: leases, reliability, limits, restart recovery, and cleanup", () => {
  it.effect(
    "keeps renewing leases when a new running call starts while the renewal loop is paused at its idle check",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const enteredIdleGate = yield* Deferred.make<void>();
        const releaseIdleGate = yield* Deferred.make<void>();
        const triggered = yield* Ref.make(false);

        const idleHook = Effect.gen(function* () {
          const first = yield* Ref.modify(triggered, (already) => [!already, true] as const);
          if (first) {
            yield* Deferred.succeed(enteredIdleGate, undefined);
            yield* Deferred.await(releaseIdleGate);
          }
        });

        const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary)).pipe(
          Effect.provideService(BackgroundCalls.LeaseRenewIdleHook, idleHook),
        );

        yield* Effect.gen(function* () {
          const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
          const { userId, membership, secret } = yield* TestServer.harness("lease-renew-race");
          yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
          const client = yield* TestServer.connect(secret);

          // Call 1 runs and completes before the 10s lease tick, leaving `active` empty when the loop wakes.
          const c1 = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "l1" } }))
              .structuredContent,
          )).call_id;
          yield* slow.release("l1");
          yield* waitForCallStatus(client, c1, "completed");

          // Wake `renewLoop` and pause it right at the `active.size === 0` check before clearing `fiber`.
          yield* TestClock.adjust("10 seconds");
          yield* Deferred.await(enteredIdleGate);

          // Start Call 2 while `renewLoop` is paused in that window. Because the check-and-clear is atomic inside
          // `SynchronizedRef.modifyEffect`, `trackRunning` waits for the clear and forks a fresh renewal loop.
          const c2Fiber = yield* Effect.forkChild(
            client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "l2" } }),
          );
          for (let i = 0; i < 10; i++) {
            yield* Effect.yieldNow;
          }
          yield* Deferred.succeed(releaseIdleGate, undefined);

          const c2 = (yield* decodeDetached((yield* Fiber.join(c2Fiber)).structuredContent)).call_id;
          yield* slow.started("l2");

          // Advance 50 seconds (past the 30s leaseDuration) in 10s ticks: renewal loop must keep Call 2 alive.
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

  it.effect("preserves the real settle error across retries and sweepOnce instead of misreporting a hub restart", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const realStore = yield* BackgroundCallStore.BackgroundCallStore;
        const contexts = yield* McpContexts.McpContexts;
        const { userId, membership, clientId, tokenId } = yield* TestServer.harness("settle-fail-real-cause");
        const key: McpContexts.Key = { userId, clientId, apiTokenId: tokenId, oauthClientId: null, launch: null };
        const contextId = yield* contexts.ensure(key);

        // Fail 6 `settle` attempts (1 initial + 4 retries + 1 first `sweepOnce`), then succeed on attempt 7.
        const settleAttempts = yield* Ref.make(0);
        const flakyStore = BackgroundCallStore.BackgroundCallStore.of({
          ...realStore,
          settle: (input) =>
            Ref.modify(settleAttempts, (n) => [n + 1, n + 1] as const).pipe(
              Effect.flatMap((attempt) =>
                attempt <= 6
                  ? Effect.fail(fakeDbError("background_calls.settle", "disk full"))
                  : realStore.settle(input),
              ),
            ),
        });

        const bg = yield* makeBackgroundCalls().pipe(
          Effect.provideService(BackgroundCallStore.BackgroundCallStore, flakyStore),
          Effect.provide(makeCustomBgLayer()),
        );

        const started = yield* decodeDetached(
          (yield* bg.startRunning(
            {
              organizationId: membership.id,
              userId,
              clientId,
              contextKey: key,
              kind: "hub",
              server: Audit.hubServer,
              resourceId: null,
              connectionName: null,
              tool: "demo_settle_fail",
            },
            Effect.succeed({ content: [McpSchema.text("finished")] }),
          )).structuredContent,
        );

        // The call settles in a fiber of its own: each retry must be asleep before the clock moves past it.
        const attempted = Effect.fnUntraced(function* (count: number) {
          for (let poll = 0; poll < 500; poll++) {
            if ((yield* Ref.get(settleAttempts)) >= count) {
              return;
            }
            yield* pollPause;
          }
          return yield* Effect.die(`Expected ${count} settle attempts, got ${yield* Ref.get(settleAttempts)}`);
        });
        // Drive through all 4 exponential settle retries, then past the 30s lease.
        yield* attempted(1);
        for (const [index, step] of (["1 second", "2 seconds", "4 seconds", "8 seconds"] as const).entries()) {
          yield* TestClock.adjust(step);
          yield* attempted(index + 2);
        }
        yield* TestClock.adjust("35 seconds");

        // First sweep: settle attempt #6 still fails, so `failExpiredLeases` MUST exclude this call (never overwrite with "restarted").
        const firstSweep = yield* bg.sweepOnce;
        expect(firstSweep.abandoned).toBe(0);
        const midStatus = yield* bg.status({ userId, contextId }, started.call_id);
        expect(midStatus.status).toBe("running");

        // Second sweep: settle attempt #7 succeeds and writes the real persistence cause.
        const secondSweep = yield* bg.sweepOnce;
        expect(secondSweep.abandoned).toBe(0);
        const finalStatus = yield* bg.status({ userId, contextId }, started.call_id);
        expect(finalStatus.status).toBe("failed");
        expect(finalStatus.error).toContain("background_calls.settle");
        expect(finalStatus.error).not.toContain("restarted");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("settles a claimed worker call with the real cause when approvals.use fails after claimForExecution", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const sql = yield* SqlClient.SqlClient;
        const realApprovals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("worker-claim-fail");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("alpha__echo", { text: "post-claim-fail" })).structuredContent,
        )).call_id;
        const apv = (yield* realApprovals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
        expect(apv).toBeDefined();
        if (apv === undefined) {
          return;
        }

        // Mark approval approved in DB without publishing the event so our custom worker handles it.
        const now = yield* DateTime.now;
        yield* sql`
            UPDATE approvals
            SET status = 'approved', granted = 'once', decided_at = ${DateTime.toDateUtc(now)},
                expires_at = ${DateTime.toDateUtc(DateTime.add(now, { minutes: 5 }))}
            WHERE id = ${apv.id}
          `;

        const failingApprovals = Approvals.Approvals.of({
          ...realApprovals,
          use: () => Effect.fail(fakeDbError("approvals.use", "db connection dropped")),
        });
        const customWorker = yield* makeBackgroundCallWorker().pipe(
          Effect.provideService(Approvals.Approvals, failingApprovals),
        );

        yield* customWorker.reconcile;
        const settled = yield* waitForCallStatus(client, callId, "failed");
        expect(settled.error).toContain("approvals.use");
        expect(settled.error).not.toContain("restarted");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reconcile isolates a corrupt approved row, settles it as failed, and still runs other rows and sweepOnce",
    () =>
      Effect.gen(function* () {
        const boundary = yield* makeWebhookBoundary;
        const ctx = yield* Layer.build(
          buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
        );

        yield* Effect.gen(function* () {
          const upstreams = yield* FakeUpstreams.Origin;
          const sql = yield* SqlClient.SqlClient;
          const approvals = yield* Approvals.Approvals;
          const worker = yield* BackgroundCallWorker.BackgroundCallWorker;
          const { userId, membership, secret } = yield* TestServer.harness("bug1-stall");
          const member = { userId, membership };
          yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
            policy: { default: "ask", tools: {} },
          });
          const client = yield* TestServer.connect(secret);

          const badCall = (yield* decodeDetached(
            (yield* client.callTool("alpha__echo", { text: "corrupt" })).structuredContent,
          )).call_id;
          const goodCall = (yield* decodeDetached(
            (yield* client.callTool("alpha__echo", { text: "healthy" })).structuredContent,
          )).call_id;
          const overdueCall = (yield* decodeDetached(
            (yield* client.callTool("alpha__echo", { text: "overdue" })).structuredContent,
          )).call_id;

          const now = yield* DateTime.now;
          const decidedAt = DateTime.toDateUtc(now);
          const approvedExpires = DateTime.toDateUtc(DateTime.add(now, { minutes: 5 }));
          const past = DateTime.toDateUtc(DateTime.subtract(now, { minutes: 1 }));
          const rows = yield* approvals.list(member);
          const badApv = rows.find((a) => a.arguments?.text.includes("corrupt"));
          const goodApv = rows.find((a) => a.arguments?.text.includes("healthy"));
          expect(badApv).toBeDefined();
          expect(goodApv).toBeDefined();

          yield* sql`
            UPDATE background_calls SET sealed_payload = ${new Uint8Array([1, 2, 3, 4])} WHERE id = ${badCall}
          `;
          yield* sql`
            UPDATE approvals
            SET status = 'approved', granted = 'once', decided_at = ${decidedAt}, expires_at = ${approvedExpires}
            WHERE id IN (${badApv?.id ?? ""}, ${goodApv?.id ?? ""})
          `;
          yield* sql`UPDATE background_calls SET expires_at = ${past} WHERE id = ${overdueCall}`;

          yield* worker.reconcile;

          const badDetail = yield* waitForCallStatus(client, badCall, "failed");
          expect(badDetail.error).toBeDefined();
          const goodDetail = yield* waitForCallStatus(client, goodCall, "completed");
          expect(goodDetail.result).toMatchObject({ content: [{ type: "text", text: "alpha: healthy" }] });
          const overdueDetail = yield* waitForCallStatus(client, overdueCall, "expired");
          expect(overdueDetail.status).toBe("expired");
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect("settles an Access call as failed when its approval has an invalid grant kind", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary).pipe(Layer.provideMerge(FakeUpstreams.layer)),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const sql = yield* SqlClient.SqlClient;
        const approvals = yield* Approvals.Approvals;
        const worker = yield* BackgroundCallWorker.BackgroundCallWorker;
        const { userId, membership, secret } = yield* TestServer.harness("access-invalid-grant");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "onreq", `${upstreams}/up/beta/mcp`, { action: "request" });
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_request_access", { resource: "onreq", reason: "need beta" })).structuredContent,
        )).call_id;
        const apv = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.kind === "access");
        expect(apv).toBeDefined();

        const now = yield* DateTime.now;
        yield* sql`
          UPDATE approvals
          SET status = 'approved', granted = 'once', decided_at = ${DateTime.toDateUtc(now)}
          WHERE id = ${apv?.id ?? ""}
        `;
        yield* worker.reconcile;

        const settled = yield* waitForCallStatus(client, callId, "failed");
        expect(settled.error).toContain("grant");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "transitions an already-detached running call to pending_approval instead of creating a second row or failing on elicitation",
    () =>
      Effect.gen(function* () {
        const boundary = yield* makeWebhookBoundary;
        const ctx = yield* Layer.build(
          buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }).pipe(
            Layer.provideMerge(FakeUpstreams.layer),
          ),
        );

        yield* Effect.gen(function* () {
          const upstreams = yield* FakeUpstreams.Origin;
          const sql = yield* SqlClient.SqlClient;
          const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
          const approvals = yield* Approvals.Approvals;
          const accessGrants = yield* AccessGrants.AccessGrants;
          const contexts = yield* McpContexts.McpContexts;
          const { userId, membership, secret, clientId, tokenId } = yield* TestServer.harness("late-approval");
          const member = { userId, membership };
          yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
            policy: { default: "ask", tools: {} },
          });
          const client = yield* TestServer.connect(secret);
          const key: McpContexts.Key = { userId, clientId, apiTokenId: tokenId, oauthClientId: null, launch: null };

          const preApprovalGate = yield* Deferred.make<void>();
          const started = yield* Deferred.make<void>();
          const elicitingCall: McpServer.ToolCall = {
            canElicit: true,
            canElicitUrl: true,
            elicited: () => Option.none(),
            wantsProgress: false,
            progress: () => Effect.void,
            log: () => Effect.void,
          };

          const fiber = yield* Effect.forkChild(
            backgroundCalls.runInline(
              {
                organizationId: membership.id,
                userId,
                clientId,
                contextKey: key,
                kind: "upstream",
                server: "alpha",
                resourceId: rid("alpha"),
                connectionName: conn("default"),
                tool: "echo",
              },
              Duration.seconds(5),
              elicitingCall,
              (activeCall) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(preApprovalGate);
                  return yield* backgroundCalls.withApprovalWait((remaining) =>
                    Effect.gen(function* () {
                      const asked = yield* Approvals.ask(approvals, {
                        call: {
                          organizationId: membership.id,
                          userId,
                          client: { id: clientId, name: "late-apv" },
                          resourceId: rid("alpha"),
                          tool: "echo",
                        },
                        args: { text: "late-approval" },
                        toolCall: activeCall,
                        question: () => "Allow?",
                        subject: "echo",
                        approvalUrl: (id) => `http://localhost:4380/approvals?id=${id}`,
                        finish: () => Effect.void,
                        maxWait: remaining,
                        session: {
                          ensureContextId: contexts.ensure(key),
                          allowed: false,
                          allow: Effect.void,
                        },
                      });
                      return yield* Approvals.AskOutcome.$match(asked, {
                        Proceed: (): Effect.Effect<readonly [boolean, McpServer.ToolAnswer]> =>
                          Effect.succeed([false, { content: [McpSchema.text("ok")] }]),
                        InputRequired: ({ input }): Effect.Effect<readonly [boolean, McpServer.ToolAnswer]> =>
                          Effect.succeed([true, input]),
                        PendingApproval: ({ approvalId, expiresAt }) =>
                          backgroundCalls
                            .registerPendingApproval({
                              organizationId: membership.id,
                              userId,
                              clientId,
                              contextKey: key,
                              approvalId,
                              kind: "upstream",
                              server: "alpha",
                              resourceId: rid("alpha"),
                              connectionName: conn("default"),
                              tool: "echo",
                              expiresAt,
                              payload: BackgroundCalls.DeferredPayload.cases.Upstream.make({
                                args: { text: "late-approval" },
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
                            })
                            .pipe(Effect.map((detached): readonly [boolean, McpServer.ToolAnswer] => [true, detached])),
                      });
                    }),
                  );
                }).pipe(
                  Effect.catchTag("CallLimitExceeded", () => Effect.die("unexpected limit")),
                  Effect.orDie,
                ),
            ),
          );

          yield* Deferred.await(started);
          yield* TestClock.adjust("5 seconds");
          const detachedAnswer = yield* Fiber.join(fiber);
          expect(Predicate.isTagged(detachedAnswer, "InputRequired")).toBe(false);
          const callId = (yield* decodeDetached(
            Predicate.isTagged(detachedAnswer, "InputRequired") ? undefined : detachedAnswer.structuredContent,
          )).call_id;

          yield* Deferred.succeed(preApprovalGate, undefined);
          const pendingDetail = yield* waitForCallStatus(client, callId, "pending_approval");
          expect(pendingDetail.approval_url).toContain("/approvals?id=apv_");

          const [rowCount] = yield* sql<{ count: string }>`
            SELECT count(*)::text AS count FROM background_calls WHERE user_id = ${userId}
          `;
          expect(Number(rowCount?.count)).toBe(1);

          const apv = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
          expect(apv).toBeDefined();
          if (apv !== undefined) {
            yield* accessGrants.decide(member, apv.id, { approve: true });
          }
          const completed = yield* waitForCallStatus(client, callId, "completed");
          expect(completed.result).toMatchObject({ content: [{ type: "text", text: "alpha: late-approval" }] });
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect("serializes approval wait against an in-flight detach insert so no duplicate row is created", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }).pipe(
          Layer.provideMerge(FakeUpstreams.layer),
        ),
      );

      yield* Effect.gen(function* () {
        const upstreams = yield* FakeUpstreams.Origin;
        const sql = yield* SqlClient.SqlClient;
        const realStore = yield* BackgroundCallStore.BackgroundCallStore;
        const approvals = yield* Approvals.Approvals;
        const accessGrants = yield* AccessGrants.AccessGrants;
        const contexts = yield* McpContexts.McpContexts;
        const { userId, membership, secret, clientId, tokenId } = yield* TestServer.harness("detach-race-dup");
        const member = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);
        const key: McpContexts.Key = { userId, clientId, apiTokenId: tokenId, oauthClientId: null, launch: null };

        // Pause `insertRunningBounded` mid-detach so the tool reaches `withApprovalWait` right inside the window.
        const insertEntered = yield* Deferred.make<void>();
        const releaseInsert = yield* Deferred.make<void>();
        const gatedStore = BackgroundCallStore.BackgroundCallStore.of({
          ...realStore,
          insertRunningBounded: (call) =>
            Deferred.succeed(insertEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseInsert)),
              Effect.andThen(realStore.insertRunningBounded(call)),
            ),
        });
        const bg = yield* makeBackgroundCalls().pipe(
          Effect.provideService(BackgroundCallStore.BackgroundCallStore, gatedStore),
          Effect.provide(makeCustomBgLayer({ backgroundAfter: Duration.seconds(5) })),
        );

        const started = yield* Deferred.make<void>();
        const approvalEntered = yield* Deferred.make<void>();
        const elicitingCall: McpServer.ToolCall = {
          canElicit: true,
          canElicitUrl: true,
          elicited: () => Option.none(),
          wantsProgress: false,
          progress: () => Effect.void,
          log: () => Effect.void,
        };

        const fiber = yield* Effect.forkChild(
          bg.runInline(
            {
              organizationId: membership.id,
              userId,
              clientId,
              contextKey: key,
              kind: "upstream",
              server: "alpha",
              resourceId: rid("alpha"),
              connectionName: conn("default"),
              tool: "echo",
            },
            Duration.seconds(5),
            elicitingCall,
            (activeCall) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                // Wait until `runInline` is mid-way through `insertRunningBounded`, then enter `withApprovalWait`.
                yield* Deferred.await(insertEntered);
                yield* Deferred.succeed(approvalEntered, undefined);
                return yield* bg.withApprovalWait((remaining) =>
                  Effect.gen(function* () {
                    const asked = yield* Approvals.ask(approvals, {
                      call: {
                        organizationId: membership.id,
                        userId,
                        client: { id: clientId, name: "detach-race" },
                        resourceId: rid("alpha"),
                        tool: "echo",
                      },
                      args: { text: "race-in-flight" },
                      toolCall: activeCall,
                      question: () => "Allow?",
                      subject: "echo",
                      approvalUrl: (id) => `http://localhost:4380/approvals?id=${id}`,
                      finish: () => Effect.void,
                      maxWait: remaining,
                      session: {
                        ensureContextId: contexts.ensure(key),
                        allowed: false,
                        allow: Effect.void,
                      },
                    });
                    return yield* Approvals.AskOutcome.$match(asked, {
                      Proceed: (): Effect.Effect<readonly [boolean, McpServer.ToolAnswer]> =>
                        Effect.succeed([false, { content: [McpSchema.text("ok")] }]),
                      InputRequired: ({ input }): Effect.Effect<readonly [boolean, McpServer.ToolAnswer]> =>
                        Effect.succeed([true, input]),
                      PendingApproval: ({ approvalId, expiresAt }) =>
                        bg
                          .registerPendingApproval({
                            organizationId: membership.id,
                            userId,
                            clientId,
                            contextKey: key,
                            approvalId,
                            kind: "upstream",
                            server: "alpha",
                            resourceId: rid("alpha"),
                            connectionName: conn("default"),
                            tool: "echo",
                            expiresAt,
                            payload: BackgroundCalls.DeferredPayload.cases.Upstream.make({
                              args: { text: "race-in-flight" },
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
                          })
                          .pipe(Effect.map((detached): readonly [boolean, McpServer.ToolAnswer] => [true, detached])),
                    });
                  }),
                );
              }).pipe(Effect.orDie),
          ),
        );

        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(approvalEntered);
        for (let i = 0; i < 20; i++) {
          yield* Effect.yieldNow;
        }
        yield* Deferred.succeed(releaseInsert, undefined);

        const detachedAnswer = yield* Fiber.join(fiber);
        expect(Predicate.isTagged(detachedAnswer, "InputRequired")).toBe(false);
        const callId = (yield* decodeDetached(
          Predicate.isTagged(detachedAnswer, "InputRequired") ? undefined : detachedAnswer.structuredContent,
        )).call_id;

        const pendingDetail = yield* waitForCallStatus(client, callId, "pending_approval");
        expect(pendingDetail.approval_url).toContain("/approvals?id=apv_");

        const [rowCount] = yield* sql<{ count: string }>`
            SELECT count(*)::text AS count FROM background_calls WHERE user_id = ${userId}
          `;
        expect(Number(rowCount?.count)).toBe(1);

        const apv = (yield* approvals.list(member)).find((a) => a.status === "pending" && a.tool === "echo");
        expect(apv).toBeDefined();
        if (apv !== undefined) {
          yield* accessGrants.decide(member, apv.id, { approve: true });
        }
        const completed = yield* waitForCallStatus(client, callId, "completed");
        expect(completed.result).toMatchObject({ content: [{ type: "text", text: "alpha: race-in-flight" }] });
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not create a hidden orphan row when a detached call already settled before transitioning to pending_approval",
    () =>
      Effect.gen(function* () {
        const boundary = yield* makeWebhookBoundary;
        const ctx = yield* Layer.build(
          buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }).pipe(
            Layer.provideMerge(FakeUpstreams.layer),
          ),
        );

        yield* Effect.gen(function* () {
          const upstreams = yield* FakeUpstreams.Origin;
          const sql = yield* SqlClient.SqlClient;
          const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
          const approvals = yield* Approvals.Approvals;
          const contexts = yield* McpContexts.McpContexts;
          const { userId, membership, secret, clientId, tokenId } = yield* TestServer.harness("orphan-transition");
          yield* addMcpServer(membership, userId, "alpha", `${upstreams}/up/alpha/mcp`, {
            policy: { default: "ask", tools: {} },
          });
          const client = yield* TestServer.connect(secret);
          const key: McpContexts.Key = { userId, clientId, apiTokenId: tokenId, oauthClientId: null, launch: null };

          const started = yield* Deferred.make<void>();
          const preApprovalGate = yield* Deferred.make<void>();
          const registerOutcome = yield* Deferred.make<Result.Result<McpSchema.CallToolResult, unknown>>();
          const passiveCall: McpServer.ToolCall = {
            canElicit: false,
            canElicitUrl: false,
            elicited: () => Option.none(),
            wantsProgress: false,
            progress: () => Effect.void,
            log: () => Effect.void,
          };

          const fiber = yield* Effect.forkChild(
            backgroundCalls.runInline(
              {
                organizationId: membership.id,
                userId,
                clientId,
                contextKey: key,
                kind: "upstream",
                server: "alpha",
                resourceId: rid("alpha"),
                connectionName: conn("default"),
                tool: "echo",
              },
              Duration.seconds(5),
              passiveCall,
              (activeCall) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(preApprovalGate);
                  return yield* backgroundCalls.withApprovalWait((remaining) =>
                    Effect.gen(function* () {
                      const asked = yield* Approvals.ask(approvals, {
                        call: {
                          organizationId: membership.id,
                          userId,
                          client: { id: clientId, name: "orphan" },
                          resourceId: rid("alpha"),
                          tool: "echo",
                        },
                        args: { text: "after-failed-lease" },
                        toolCall: activeCall,
                        question: () => "Allow?",
                        subject: "echo",
                        approvalUrl: (id) => `http://localhost:4380/approvals?id=${id}`,
                        finish: () => Effect.void,
                        maxWait: remaining,
                        session: {
                          ensureContextId: contexts.ensure(key),
                          allowed: false,
                          allow: Effect.void,
                        },
                      });
                      return yield* Approvals.AskOutcome.$match(asked, {
                        Proceed: (): Effect.Effect<readonly [boolean, McpServer.ToolAnswer]> =>
                          Effect.succeed([false, { content: [McpSchema.text("ok")] }]),
                        InputRequired: ({ input }): Effect.Effect<readonly [boolean, McpServer.ToolAnswer]> =>
                          Effect.succeed([true, input]),
                        PendingApproval: ({ approvalId, expiresAt }) =>
                          backgroundCalls
                            .registerPendingApproval({
                              organizationId: membership.id,
                              userId,
                              clientId,
                              contextKey: key,
                              approvalId,
                              kind: "upstream",
                              server: "alpha",
                              resourceId: rid("alpha"),
                              connectionName: conn("default"),
                              tool: "echo",
                              expiresAt,
                              payload: BackgroundCalls.DeferredPayload.cases.Upstream.make({
                                args: { text: "after-failed-lease" },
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
                            })
                            .pipe(
                              Effect.result,
                              Effect.tap((outcome) => Deferred.succeed(registerOutcome, outcome)),
                              Effect.flatMap((outcome) =>
                                Result.isSuccess(outcome)
                                  ? Effect.succeed([true, outcome.success] as const)
                                  : Effect.succeed([
                                      true,
                                      { content: [McpSchema.text("already settled")], isError: true },
                                    ] as const),
                              ),
                            ),
                      });
                    }),
                  );
                }).pipe(Effect.orDie),
            ),
          );

          yield* Deferred.await(started);
          yield* TestClock.adjust("5 seconds");
          const detachedAnswer = yield* Fiber.join(fiber);
          expect(Predicate.isTagged(detachedAnswer, "InputRequired")).toBe(false);
          const callId = (yield* decodeDetached(
            Predicate.isTagged(detachedAnswer, "InputRequired") ? undefined : detachedAnswer.structuredContent,
          )).call_id;

          // Fail the detached `running` row before the background fiber reaches `registerPendingApproval`.
          const pastLease = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { minutes: 1 }));
          yield* sql`
            UPDATE background_calls SET lease_expires_at = ${pastLease} WHERE id = ${callId}
          `;
          const swept = yield* backgroundCalls.sweepOnce;
          expect(swept.abandoned).toBe(1);

          yield* Deferred.succeed(preApprovalGate, undefined);
          const outcome = yield* Deferred.await(registerOutcome);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(Predicate.isTagged(outcome.failure, "CallAlreadySettled")).toBe(true);
          }

          // Must NOT have inserted a second hidden row; the original call remains failed.
          const [rowCount] = yield* sql<{ count: string }>`
            SELECT count(*)::text AS count FROM background_calls WHERE user_id = ${userId}
          `;
          expect(Number(rowCount?.count)).toBe(1);
          const status = yield* decodeDetail(
            (yield* client.callTool("hub_call_status", { call_id: callId })).structuredContent,
          );
          expect(status.status).toBe("failed");
          expect(status.error).toContain("restarted");
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a slow inline call running and returns its result when detaching hits a concurrency limit", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, {
          backgroundAfter: Duration.seconds(5),
          backgroundMaxConcurrentPerSession: 1,
        }),
      );

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("stay-inline-limit");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const blocker = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "blocker" } }))
            .structuredContent,
        )).call_id;
        yield* slow.started("blocker");

        // `hub_call_start` refuses up front without starting the tool.
        const startErr = yield* client
          .callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "never-started" } })
          .pipe(Effect.flip);
        expect(startErr.message).toContain("limit of 1");
        expect(yield* slow.invocations("never-started")).toBe(0);

        // Direct inline call hitting `backgroundAfter` stays attached and returns its result when finished.
        const inlineFiber = yield* Effect.forkChild(
          client.callTool("slow__work", { key: "stay-attached" }, { timeout: callTimeout }),
        );
        yield* slow.started("stay-attached");
        yield* TestClock.adjust("5 seconds");
        for (let i = 0; i < 20; i++) {
          yield* Effect.yieldNow;
        }
        yield* slow.release("stay-attached");

        const result = yield* Fiber.join(inlineFiber);
        expect(result.isError).not.toBe(true);
        expect(textOf(result)).toBe("done: stay-attached");

        yield* slow.release("blocker");
        yield* waitForCallStatus(client, blocker, "completed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a slow inline call running and returns its result when detaching fails to insert into the DB", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(5) }),
      );

      yield* Effect.gen(function* () {
        const realStore = yield* BackgroundCallStore.BackgroundCallStore;
        const { userId, membership, clientId, tokenId } = yield* TestServer.harness("stay-inline-db");
        const key: McpContexts.Key = { userId, clientId, apiTokenId: tokenId, oauthClientId: null, launch: null };

        const failingStore = BackgroundCallStore.BackgroundCallStore.of({
          ...realStore,
          insertRunningBounded: () => Effect.fail(fakeDbError("background_calls.insertRunningBounded", "db read-only")),
        });
        const bg = yield* makeBackgroundCalls().pipe(
          Effect.provideService(BackgroundCallStore.BackgroundCallStore, failingStore),
          Effect.provide(makeCustomBgLayer({ backgroundAfter: Duration.seconds(5) })),
        );

        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const passiveCall: McpServer.ToolCall = {
          canElicit: false,
          canElicitUrl: false,
          elicited: () => Option.none(),
          wantsProgress: false,
          progress: () => Effect.void,
          log: () => Effect.void,
        };

        const fiber = yield* Effect.forkChild(
          bg.runInline(
            {
              organizationId: membership.id,
              userId,
              clientId,
              contextKey: key,
              kind: "hub",
              server: Audit.hubServer,
              resourceId: null,
              connectionName: null,
              tool: "slow_op",
            },
            Duration.seconds(5),
            passiveCall,
            () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                return { content: [McpSchema.text("survived-db-error")] };
              }),
          ),
        );

        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        for (let i = 0; i < 20; i++) {
          yield* Effect.yieldNow;
        }
        yield* Deferred.succeed(release, undefined);

        const answer = yield* Fiber.join(fiber);
        expect(Predicate.isTagged(answer, "InputRequired")).toBe(false);
        if (!Predicate.isTagged(answer, "InputRequired")) {
          expect(textOf(answer)).toBe("survived-db-error");
        }
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("enforces per-session and per-user concurrent call limits up front on hub_call_start", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, {
          backgroundMaxConcurrentPerSession: 2,
          backgroundMaxConcurrentPerUser: 3,
        }),
      );

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("limits-calls");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const launchA = yield* TestServer.connect(secret, { launch: "la" });
        const launchB = yield* TestServer.connect(secret, { launch: "lb" });

        const s1 = (yield* decodeDetached(
          (yield* launchA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s1" } }))
            .structuredContent,
        )).call_id;
        const s2 = (yield* decodeDetached(
          (yield* launchA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s2" } }))
            .structuredContent,
        )).call_id;

        const sessionCapErr = yield* launchA
          .callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s3-blocked" } })
          .pipe(Effect.flip);
        expect(sessionCapErr.message).toContain("limit of 2");
        expect(yield* slow.invocations("s3-blocked")).toBe(0);

        const s3 = (yield* decodeDetached(
          (yield* launchB.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s3b" } }))
            .structuredContent,
        )).call_id;
        const userCapErr = yield* launchB
          .callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "s4b-blocked" } })
          .pipe(Effect.flip);
        expect(userCapErr.message).toContain("limit of 3");
        expect(yield* slow.invocations("s4b-blocked")).toBe(0);

        yield* slow.release("s1");
        yield* slow.release("s2");
        yield* slow.release("s3b");
        yield* waitForCallStatus(launchA, s1, "completed");
        yield* waitForCallStatus(launchA, s2, "completed");
        yield* waitForCallStatus(launchB, s3, "completed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("enforces concurrent call and watch limits atomically under parallel requests", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, {
          backgroundMaxConcurrentPerSession: 2,
          backgroundMaxWatchesPerCall: 2,
        }),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { userId, membership, secret } = yield* TestServer.harness("limits-atomic");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const starts = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, index) => index),
          (index) =>
            client
              .callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: `par-${index}` } })
              .pipe(Effect.result),
          { concurrency: "unbounded" },
        );
        const succeeded = starts.filter(Result.isSuccess);
        expect(succeeded).toHaveLength(2);
        const [activeCount] = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM background_calls
          WHERE user_id = ${userId} AND status IN ('running', 'pending_approval')
        `;
        expect(Number(activeCount?.count)).toBe(2);

        const firstCallId = (yield* decodeDetached(succeeded[0]?.success.structuredContent)).call_id;
        const watches = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, index) => index),
          (index) =>
            client
              .callTool("hub_call_watch", {
                call_id: firstCallId,
                callback_url: `https://hooks.example.com/par-${index}`,
              })
              .pipe(Effect.result),
          { concurrency: "unbounded" },
        );
        expect(watches.filter(Result.isSuccess)).toHaveLength(2);
        const [watchCount] = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM background_call_watches WHERE call_id = ${firstCallId}
        `;
        expect(Number(watchCount?.count)).toBe(2);

        for (let index = 0; index < 8; index++) {
          yield* slow.release(`par-${index}`);
        }
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("enforces the per-call watch limit on hub_call_watch", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary, { backgroundMaxWatchesPerCall: 2 }));

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("limits-watches");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "wcap" } }))
            .structuredContent,
        )).call_id;

        yield* client.callTool("hub_call_watch", { call_id: callId, callback_url: "https://hooks.example.com/w1" });
        yield* client.callTool("hub_call_watch", { call_id: callId, callback_url: "https://hooks.example.com/w2" });
        const watchCapErr = yield* client
          .callTool("hub_call_watch", { call_id: callId, callback_url: "https://hooks.example.com/w3" })
          .pipe(Effect.flip);
        expect(watchCapErr.message).toContain("maximum of 2 watches");

        yield* slow.release("wcap");
        yield* waitForCallStatus(client, callId, "completed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("truncates oversized stored results and webhook bodies with clear markers", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, {
          backgroundMaxResultBytes: 2048,
          backgroundMaxWebhookBytes: 1024,
        }),
      );

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("limits-truncate");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const callId = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", {
            server: "slow",
            tool: "work",
            arguments: { key: "big", size: 5000 },
          })).structuredContent,
        )).call_id;
        yield* client.callTool("hub_call_watch", { call_id: callId, callback_url: "https://hooks.example.com/big" });

        yield* slow.release("big");
        const bigDone = yield* waitForCallStatus(client, callId, "completed");
        const storedText = textOf(bigDone.result ?? { content: [] });
        expect(storedText).toContain("[Truncated: tool result exceeded 2048 bytes]");
        const storedEncoded = yield* Schema.encodeEffect(Schema.fromJsonString(McpSchema.CallToolResult))(
          bigDone.result ?? { content: [] },
        );
        expect(new TextEncoder().encode(storedEncoded).byteLength).toBeLessThanOrEqual(2048);

        const hooks = yield* waitForWebhooks(boundary, 1);
        const hook = hooks[0];
        expect(hook).toBeDefined();
        expect(new TextEncoder().encode(hook?.rawBody ?? "").byteLength).toBeLessThanOrEqual(1024);
        expect(hook?.payload?.truncated).toBe(true);
        expect(textOf(hook?.payload?.result ?? { content: [] })).toContain("Truncated");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("fails in-flight running calls on graceful shutdown without re-running them and fires watches", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const dbCtx = yield* Layer.build(TestDatabase.layer);
      const sharedDb = Layer.succeed(SqlClient.SqlClient, yield* Effect.provide(SqlClient.SqlClient, dbCtx));

      let tokenSecret = "";
      let runningCallId = BackgroundCallStore.CallId.make("cal_placeholder");

      const firstScope = yield* Scope.make();
      const firstServer = yield* Layer.buildWithScope(buildServer(sharedDb, boundary), firstScope);
      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("restart-running");
        tokenSecret = secret;
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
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
      }).pipe(Effect.provide(firstServer));

      yield* Scope.close(firstScope, Exit.void);

      const secondServer = yield* Layer.build(buildServer(sharedDb, boundary));
      yield* Effect.gen(function* () {
        const client = yield* TestServer.connect(tokenSecret);
        const abandoned = yield* decodeDetail(
          (yield* client.callTool("hub_call_status", { call_id: runningCallId })).structuredContent,
        );
        expect(abandoned.status).toBe("failed");
        expect(abandoned.error).toContain("restarted");
        expect(yield* slow.invocations("in-flight")).toBe(1);

        const hooks = yield* waitForWebhooks(boundary, 1);
        expect(hooks[0]?.payload).toMatchObject({ call_id: runningCallId, status: "failed" });

        yield* slow.release("in-flight");
      }).pipe(Effect.provide(secondServer));
    }).pipe(Effect.scoped),
  );

  it.effect("survives restart for pending_approval calls and executes them once approved after restart", () =>
    Effect.gen(function* () {
      const boundary = yield* makeWebhookBoundary;
      const dbCtx = yield* Layer.build(TestDatabase.layer);
      const sharedDb = Layer.succeed(SqlClient.SqlClient, yield* Effect.provide(SqlClient.SqlClient, dbCtx));
      const upstreamsCtx = yield* Layer.build(FakeUpstreams.layer);
      const upstreamsOrigin = yield* Effect.provide(FakeUpstreams.Origin, upstreamsCtx);

      let tokenSecret = "";
      let pendingCallId = BackgroundCallStore.CallId.make("cal_placeholder");
      let pendingApprovalId: Approval.ApprovalId | undefined;
      let ownerMember: { readonly userId: Session.UserId; readonly membership: Session.Membership } | undefined;

      const firstScope = yield* Scope.make();
      const firstServer = yield* Layer.buildWithScope(buildServer(sharedDb, boundary), firstScope);
      yield* Effect.gen(function* () {
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, secret } = yield* TestServer.harness("restart-pending");
        tokenSecret = secret;
        ownerMember = { userId, membership };
        yield* addMcpServer(membership, userId, "alpha", `${upstreamsOrigin}/up/alpha/mcp`, {
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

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

      yield* Scope.close(firstScope, Exit.void);

      const secondServer = yield* Layer.build(buildServer(sharedDb, boundary));
      yield* Effect.gen(function* () {
        const accessGrants = yield* AccessGrants.AccessGrants;
        const client = yield* TestServer.connect(tokenSecret);

        const stillPending = yield* decodeDetail(
          (yield* client.callTool("hub_call_status", { call_id: pendingCallId })).structuredContent,
        );
        expect(stillPending.status).toBe("pending_approval");
        if (ownerMember !== undefined && pendingApprovalId !== undefined) {
          yield* accessGrants.decide(ownerMember, pendingApprovalId, { approve: true });
        }
        const survived = yield* waitForCallStatus(client, pendingCallId, "completed");
        expect(survived.result).toMatchObject({ content: [{ type: "text", text: "alpha: after-restart" }] });

        const hooks = yield* waitForWebhooks(boundary, 1);
        expect(hooks[0]?.payload).toMatchObject({ call_id: pendingCallId, status: "completed" });
      }).pipe(Effect.provide(secondServer));
    }).pipe(Effect.scoped),
  );

  it.effect("fails running calls with an expired lease on sweep after an ungraceful crash", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
        const sql = yield* SqlClient.SqlClient;
        const { userId, membership, secret } = yield* TestServer.harness("crash-lease");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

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

        yield* slow.release("crashed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect("deletes settled background calls older than backgroundCallRetention while keeping recent ones", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { userId, membership, secret } = yield* TestServer.harness("retention-cleanup");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        const oldCall = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "old" } }))
            .structuredContent,
        )).call_id;
        const freshCall = (yield* decodeDetached(
          (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "fresh" } }))
            .structuredContent,
        )).call_id;
        yield* slow.release("old");
        yield* slow.release("fresh");
        yield* waitForCallStatus(client, oldCall, "completed");
        yield* waitForCallStatus(client, freshCall, "completed");

        const cleanup = yield* makeCleanup({
          ...Cleanup.defaults,
          auditRetention: Duration.days(90),
          backgroundCallRetention: Duration.days(7),
          blobGrace: Duration.days(1),
        });
        const oldSettledAt = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { days: 8 }));
        yield* sql`
          UPDATE background_calls SET settled_at = ${oldSettledAt} WHERE id = ${oldCall}
        `;
        const swept = yield* cleanup.runOnce;
        expect(swept?.backgroundCalls).toBe(1);

        expect((yield* client.callTool("hub_call_status", { call_id: oldCall }).pipe(Effect.flip)).message).toContain(
          "No background call",
        );
        const kept = yield* decodeDetail(
          (yield* client.callTool("hub_call_status", { call_id: freshCall })).structuredContent,
        );
        expect(kept.status).toBe("completed");
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );
});
