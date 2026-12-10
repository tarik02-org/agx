// @effect-diagnostics unstableApiUsage:off experimentalApiUsage:off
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
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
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
import * as Cleanup from "../src/Cleanup.ts";
import { makeCleanup } from "../src/CleanupLive.ts";
import * as Configuration from "../src/Configuration.ts";
import { EventBusTest } from "../src/EventBusTest.ts";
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
    parameters: Schema.Struct({ key: Schema.String }),
    handler: ({ key }) =>
      Effect.gen(function* () {
        yield* Ref.update(counts, (map) => new Map(map).set(key, (map.get(key) ?? 0) + 1));
        const reachedGate = yield* getOrCreateGate(reached, key);
        yield* Deferred.succeed(reachedGate, undefined);
        const gate = yield* getOrCreateGate(gates, key);
        yield* Deferred.await(gate);
        return { content: [McpSchema.text(`done: ${key}`)] };
      }),
  });

  const route = HttpRouter.use((router) =>
    Effect.gen(function* () {
      const server = yield* makeMcpServer({ name: "slow", version: "1.0.0" });
      yield* router.add("*", "/up/slow/mcp", server.serve({ tools: [workTool], clientKey: "slow" }));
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
}

const ip = (text: string) => Result.getOrThrow(NetAddress.ipFromString(text));

const makeWebhookBoundary = Effect.gen(function* () {
  const received = yield* Ref.make<ReadonlyArray<RecordedWebhook>>([]);
  const attemptsByUrl = yield* Ref.make(new Map<string, number>());
  const responder = yield* Ref.make<(url: string, attemptIndex: number) => Response>(
    () => new Response("ok", { status: 200 }),
  );
  const rebindIp = yield* Ref.make("93.184.216.34");

  const dnsLookup = (host: string): Effect.Effect<ReadonlyArray<NetAddress.IpAddress>> =>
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

  const boundary: FakeWebhookReceiver = {
    received,
    responder,
    setRebindTarget: (next) => Ref.set(rebindIp, next),
    layerHttp,
    layerDns,
  };
  return boundary;
});

const buildServer = <E>(
  dbLayer: Layer.Layer<SqlClient.SqlClient, E>,
  boundary: FakeWebhookReceiver,
  serverConfig: Partial<ServerConfig.ServerConfig["Service"]> = {},
) =>
  HttpRouter.serve(Server.layerRoutes).pipe(
    Layer.provideMerge(Server.layerServices),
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

const verifyHmacSha256 = (secret: string, rawBody: string, headerValue: string | null) =>
  Effect.gen(function* () {
    const mac = yield* Mac.Mac;
    const encoder = new TextEncoder();
    const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(secret));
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

describe("background calls", () => {
  it.effect("auto-backgrounds slow upstream calls after backgroundAfter and stores their outcome", () =>
    Effect.gen(function* () {
      const slow = yield* makeSlowUpstream;
      const boundary = yield* makeWebhookBoundary;
      const ctx = yield* Layer.build(
        buildServer(TestDatabase.layer, boundary, { backgroundAfter: Duration.seconds(45) }),
      );

      yield* Effect.gen(function* () {
        const { userId, membership, secret } = yield* TestServer.harness("slow-auto");
        yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
        const client = yield* TestServer.connect(secret);

        // Fast call completes inline without creating a background call
        yield* slow.release("fast");
        expect(textOf(yield* client.callTool("slow__work", { key: "fast" }, { timeout: callTimeout }))).toBe(
          "done: fast",
        );
        expect((yield* decodeList((yield* client.callTool("hub_call_list", {})).structuredContent)).calls).toEqual([]);

        // Slow call detaches after 45s and returns non-error { status: "running", call_id, ... }
        const fiber = yield* Effect.forkChild(client.callTool("slow__work", { key: "long" }, { timeout: callTimeout }));
        yield* slow.started("long");
        yield* TestClock.adjust("45 seconds");
        const detached = yield* Fiber.join(fiber);
        expect(detached.isError).not.toBe(true);
        const body = yield* decodeDetached(detached.structuredContent);
        expect(body).toMatchObject({ status: "running", server: "slow", tool: "work" });
        expect(body.next).toContain(body.call_id);

        const runningDetail = yield* decodeDetail(
          (yield* client.callTool("hub_call_status", { call_id: body.call_id })).structuredContent,
        );
        expect(runningDetail).toMatchObject({ call_id: body.call_id, status: "running", settled_at: null });

        // Release upstream -> background execution finishes and settles
        yield* slow.release("long");
        const waited = yield* decodeWait(
          (yield* client.callTool("hub_call_wait", { call_ids: [body.call_id], timeout_seconds: 30 }))
            .structuredContent,
        );
        expect(waited).toMatchObject({
          timed_out: false,
          calls: [
            {
              call_id: body.call_id,
              server: "slow",
              tool: "work",
              status: "completed",
              result: { content: [{ type: "text", text: "done: long" }] },
            },
          ],
        });
      }).pipe(Effect.provide(ctx));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "executes deferred pending_approval calls with the user's connection at approval time, and handles deny, failure, expiry, management and access",
    () =>
      Effect.gen(function* () {
        const boundary = yield* makeWebhookBoundary;
        const upstreamCtx = yield* Layer.build(FakeUpstreams.layer);
        const fakeOrigin = yield* FakeUpstreams.Origin.pipe(Effect.provide(upstreamCtx));
        const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

        yield* Effect.gen(function* () {
          const grants = yield* AccessGrants.AccessGrants;
          const approvals = yield* Approvals.Approvals;
          const credentials = yield* UpstreamCredentials.UpstreamCredentials;
          const configuration = yield* Configuration.Configuration;
          const { userId, membership, member, secret } = yield* TestServer.harness("approval-lifecycle", {
            manage: true,
          });

          // 1. Personal-token server under `ask`: rotate token AFTER call goes pending, verify approval uses new token
          yield* addMcpServer(membership, userId, "tokened", `${fakeOrigin}/up/tokened/mcp`, {
            auth: [Resource.McpAuthMethod.cases.Bearer.make({})],
            policy: { default: "ask", tools: {} },
          });
          yield* credentials.connect(
            member,
            rid("tokened"),
            conn("default"),
            Credential.PersonalSecretInput.cases.Bearer.make({ token: "token-v1" }),
          );
          yield* addMcpServer(membership, userId, "beta", `${fakeOrigin}/up/beta/mcp`, {
            policy: { default: "ask", tools: {} },
          });
          yield* addMcpServer(membership, userId, "req", `${fakeOrigin}/up/alpha/mcp`, {
            action: "request",
          });

          const client = yield* TestServer.connect(secret);

          const heldConn = yield* decodeDetached((yield* client.callTool("tokened__whoami", {})).structuredContent);
          expect(heldConn).toMatchObject({ status: "pending_approval", server: "tokened", tool: "whoami" });
          const connApproval = (yield* approvals.list(member)).find((a) => a.resourceId === "tokened");
          if (connApproval === undefined) {
            return yield* Effect.die("missing tokened approval");
          }
          expect(connApproval.status).toBe("pending");

          // Rotate the user's connection token before approving
          yield* credentials.connect(
            member,
            rid("tokened"),
            conn("default"),
            Credential.PersonalSecretInput.cases.Bearer.make({ token: "token-v2" }),
          );
          yield* grants.decide(member, connApproval.id, { approve: true, grant: "once" });
          const connDone = yield* decodeWait(
            (yield* client.callTool("hub_call_wait", { call_ids: [heldConn.call_id], timeout_seconds: 10 }))
              .structuredContent,
          );
          expect(connDone).toMatchObject({
            timed_out: false,
            calls: [
              {
                call_id: heldConn.call_id,
                status: "completed",
                result: { content: [{ type: "text", text: "token-v2" }] },
              },
            ],
          });
          expect((yield* approvals.list(member)).find((a) => a.id === connApproval.id)).toMatchObject({
            status: "used",
            callStatus: "completed",
          });

          // 2. Denied call settles as `denied`
          const heldDeny = yield* decodeDetached(
            (yield* client.callTool("beta__create_issue", { title: "nope" })).structuredContent,
          );
          const denyApproval = (yield* approvals.list(member)).find(
            (a) => a.status === "pending" && a.resourceId === "beta",
          );
          if (denyApproval === undefined) {
            return yield* Effect.die("missing deny approval");
          }
          yield* grants.decide(member, denyApproval.id, { approve: false });
          expect(
            yield* decodeDetail(
              (yield* client.callTool("hub_call_status", { call_id: heldDeny.call_id })).structuredContent,
            ),
          ).toMatchObject({
            call_id: heldDeny.call_id,
            status: "denied",
          });

          // 3. Upstream tool error after approval settles as `failed` and approval shows `callStatus: "failed"`
          const heldFail = yield* decodeDetached(
            (yield* client.callTool("beta__create_issue", { title: "fail" })).structuredContent,
          );
          const failApproval = (yield* approvals.list(member)).find(
            (a) => a.status === "pending" && a.resourceId === "beta",
          );
          if (failApproval === undefined) {
            return yield* Effect.die("missing fail approval");
          }
          yield* grants.decide(member, failApproval.id, { approve: true, grant: "once" });
          const failSettled = yield* decodeWait(
            (yield* client.callTool("hub_call_wait", { call_ids: [heldFail.call_id], timeout_seconds: 10 }))
              .structuredContent,
          );
          expect(failSettled).toMatchObject({
            timed_out: false,
            calls: [
              {
                call_id: heldFail.call_id,
                status: "failed",
                error: "the tracker refused",
                result: { isError: true },
              },
            ],
          });
          expect((yield* approvals.list(member)).find((a) => a.id === failApproval.id)).toMatchObject({
            status: "used",
            callStatus: "failed",
          });

          // 4. Destructive management call (`hub_apply` delete_resource) detaches and executes on approval
          yield* client.callTool("hub_apply", {
            changes: [
              {
                op: "create_resource",
                id: "ephemeral",
                name: "Ephemeral",
                spec: Resource.ResourceSpec.cases.Instructions.make({ content: "bye", order: 500 }),
              },
            ],
          });
          const heldMgmt = yield* decodeDetached(
            (yield* client.callTool("hub_apply", { changes: [{ op: "delete_resource", id: "ephemeral" }] }))
              .structuredContent,
          );
          expect(heldMgmt).toMatchObject({ status: "pending_approval", server: "@agx-hub", tool: "hub_apply" });
          expect((yield* configuration.visibleResources(member)).map((r) => r.id)).toContain("ephemeral");
          const mgmtApproval = (yield* approvals.list(member)).find(
            (a) => a.status === "pending" && a.tool === "hub_apply",
          );
          if (mgmtApproval === undefined) {
            return yield* Effect.die("missing management approval");
          }
          yield* grants.decide(member, mgmtApproval.id, { approve: true, grant: "once" });
          const mgmtDone = yield* decodeWait(
            (yield* client.callTool("hub_call_wait", { call_ids: [heldMgmt.call_id], timeout_seconds: 10 }))
              .structuredContent,
          );
          expect(mgmtDone).toMatchObject({
            timed_out: false,
            calls: [{ call_id: heldMgmt.call_id, status: "completed" }],
          });
          expect((yield* configuration.visibleResources(member)).map((r) => r.id)).not.toContain("ephemeral");

          // 5. `hub_request_access` detaches to `pending_approval` and settles as `completed` on approval
          const heldAccess = yield* decodeDetached(
            (yield* client.callTool("hub_request_access", { resource: "req", reason: "need it" })).structuredContent,
          );
          expect(heldAccess).toMatchObject({
            status: "pending_approval",
            server: "@agx-hub",
            tool: "hub_request_access",
          });
          const accessApproval = (yield* approvals.list(member)).find(
            (a) => a.status === "pending" && a.kind === "access",
          );
          if (accessApproval === undefined) {
            return yield* Effect.die("missing access approval");
          }
          yield* grants.decide(member, accessApproval.id, { approve: true, grant: "session" });
          expect(
            yield* decodeDetail(
              (yield* client.callTool("hub_call_status", { call_id: heldAccess.call_id })).structuredContent,
            ),
          ).toMatchObject({
            call_id: heldAccess.call_id,
            status: "completed",
          });

          // 6. Expiry settles pending call as `expired` and fires webhook without needing status poll
          const heldExp = yield* decodeDetached(
            (yield* client.callTool("beta__create_issue", { title: "expire-me" })).structuredContent,
          );
          yield* client.callTool("hub_call_watch", {
            call_id: heldExp.call_id,
            callback_url: "https://hooks.example.com/expired",
          });
          yield* TestClock.adjust("16 minutes");
          const webhooks = yield* waitForWebhooks(boundary, 1);
          expect(webhooks[0]?.payload).toMatchObject({
            call_id: heldExp.call_id,
            server: "beta",
            tool: "create_issue",
            status: "expired",
          });
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "supports hub_call_start, hub_call_wait modes/fail_fast/timeout, hub_call_list filtering, and strict session/user ownership",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const upstreamCtx = yield* Layer.build(FakeUpstreams.layer);
        const fakeOrigin = yield* FakeUpstreams.Origin.pipe(Effect.provide(upstreamCtx));
        const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

        yield* Effect.gen(function* () {
          const grants = yield* AccessGrants.AccessGrants;
          const approvals = yield* Approvals.Approvals;
          const org = { id: "org-bg-ops", name: "BG Ops", role: "owner" as const };
          const alice = yield* TestServer.harness("alice-bg", { organization: org, manage: true });
          const bob = yield* TestServer.harness("bob-bg", { organization: { ...org, role: "member" }, manage: false });

          yield* addMcpServer(alice.membership, alice.userId, "slow", `${slow.origin}/up/slow/mcp`);
          yield* addMcpServer(alice.membership, alice.userId, "alpha", `${fakeOrigin}/up/alpha/mcp`, {
            policy: { default: "allow", tools: { danger: "block", echo: "ask" } },
          });

          const aliceA = yield* TestServer.connect(alice.secret, { launch: "session-a" });
          const aliceB = yield* TestServer.connect(alice.secret, { launch: "session-b" });
          const bobClient = yield* TestServer.connect(bob.secret, { launch: "session-a" });

          // hub_call_start enforces policy (`block` fails, `ask` -> `pending_approval`, `allow` -> `running`)
          const blocked = yield* aliceA
            .callTool("hub_call_start", { server: "alpha", tool: "danger", arguments: {} })
            .pipe(Effect.flip);
          expect(blocked.message).toContain("blocked");

          // hub_call_start refuses hub_call_* control tools and respects manage permission
          const selfStart = yield* aliceA
            .callTool("hub_call_start", { tool: "hub_call_status", arguments: {} })
            .pipe(Effect.flip);
          expect(selfStart.message).toContain("cannot be started");
          const bobMgmt = yield* bobClient
            .callTool("hub_call_start", { tool: "hub_list", arguments: {} })
            .pipe(Effect.flip);
          expect(bobMgmt.message).toContain("not available");

          // Start a hub tool (`hub_list`) explicitly in background
          const hubStarted = yield* decodeDetached(
            (yield* aliceA.callTool("hub_call_start", { tool: "hub_list", arguments: {} })).structuredContent,
          );
          expect(hubStarted).toMatchObject({ status: "running", server: "@agx-hub", tool: "hub_list" });
          const hubWaited = yield* decodeWait(
            (yield* aliceA.callTool("hub_call_wait", { call_ids: [hubStarted.call_id], timeout_seconds: 10 }))
              .structuredContent,
          );
          expect(hubWaited).toMatchObject({
            timed_out: false,
            calls: [{ call_id: hubStarted.call_id, status: "completed" }],
          });

          // Start 3 slow calls and test `any`, `at_least`, `all`, and `timeout_seconds`
          const c1 = (yield* decodeDetached(
            (yield* aliceA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "w1" } }))
              .structuredContent,
          )).call_id;
          const c2 = (yield* decodeDetached(
            (yield* aliceA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "w2" } }))
              .structuredContent,
          )).call_id;
          const c3 = (yield* decodeDetached(
            (yield* aliceA.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "w3" } }))
              .structuredContent,
          )).call_id;
          yield* slow.started("w1");
          yield* slow.started("w2");
          yield* slow.started("w3");

          // Timeout returns timed_out: true with current states
          const waitStarted = yield* Deferred.make<void>();
          const waitTimeoutFiber = yield* Effect.forkChild(
            aliceA.callTool(
              "hub_call_wait",
              { call_ids: [c1], timeout_seconds: 5 },
              {
                timeout: callTimeout,
                onProgress: () => Effect.asVoid(Deferred.succeed(waitStarted, undefined)),
              },
            ),
          );
          yield* Deferred.await(waitStarted);
          yield* TestClock.adjust("5 seconds");
          expect(yield* decodeWait((yield* Fiber.join(waitTimeoutFiber)).structuredContent)).toMatchObject({
            timed_out: true,
            calls: [{ call_id: c1, status: "running" }],
          });

          // mode: "any" returns as soon as 1 completes
          const anyFiber = yield* Effect.forkChild(
            aliceA.callTool(
              "hub_call_wait",
              { call_ids: [c1, c2, c3], mode: "any", timeout_seconds: 60 },
              { timeout: callTimeout },
            ),
          );
          yield* slow.release("w1");
          expect(yield* decodeWait((yield* Fiber.join(anyFiber)).structuredContent)).toMatchObject({
            timed_out: false,
            calls: [
              { call_id: c1, status: "completed" },
              { call_id: c2, status: "running" },
              { call_id: c3, status: "running" },
            ],
          });

          // mode: "at_least" count: 2 waits until 2nd completes
          const atLeastFiber = yield* Effect.forkChild(
            aliceA.callTool(
              "hub_call_wait",
              { call_ids: [c1, c2, c3], mode: "at_least", count: 2, timeout_seconds: 60 },
              { timeout: callTimeout },
            ),
          );
          yield* slow.release("w2");
          expect(yield* decodeWait((yield* Fiber.join(atLeastFiber)).structuredContent)).toMatchObject({
            timed_out: false,
            calls: [
              { call_id: c1, status: "completed" },
              { call_id: c2, status: "completed" },
              { call_id: c3, status: "running" },
            ],
          });

          // fail_fast: true returns early when one call is denied while another is still running
          const askStarted = yield* decodeDetached(
            (yield* aliceA.callTool("hub_call_start", { server: "alpha", tool: "echo", arguments: { text: "ff" } }))
              .structuredContent,
          );
          expect(askStarted).toMatchObject({ status: "pending_approval", server: "alpha", tool: "echo" });
          const ffFiber = yield* Effect.forkChild(
            aliceA.callTool(
              "hub_call_wait",
              { call_ids: [c3, askStarted.call_id], mode: "all", fail_fast: true, timeout_seconds: 60 },
              { timeout: callTimeout },
            ),
          );
          const [pendingApv] = yield* approvals.list(alice.member);
          if (pendingApv === undefined) {
            return yield* Effect.die("missing ask approval");
          }
          yield* grants.decide(alice.member, pendingApv.id, { approve: false });
          expect(yield* decodeWait((yield* Fiber.join(ffFiber)).structuredContent)).toMatchObject({
            timed_out: false,
            calls: [
              { call_id: c3, status: "running" },
              { call_id: askStarted.call_id, status: "denied" },
            ],
          });

          // Validation errors on hub_call_wait
          expect(
            (yield* aliceA.callTool("hub_call_wait", { call_ids: [c1], mode: "at_least" }).pipe(Effect.flip)).message,
          ).toContain("requires count");
          expect(
            (yield* aliceA.callTool("hub_call_wait", { call_ids: [c1], mode: "all", count: 1 }).pipe(Effect.flip))
              .message,
          ).toContain("only valid");

          // hub_call_list filtering & strict session/user isolation
          const allList = (yield* decodeList((yield* aliceA.callTool("hub_call_list", {})).structuredContent)).calls;
          expect(allList.map((c) => c.call_id)).toEqual(
            expect.arrayContaining([hubStarted.call_id, c1, c2, c3, askStarted.call_id]),
          );
          const deniedOnly = (yield* decodeList(
            (yield* aliceA.callTool("hub_call_list", { status: "denied" })).structuredContent,
          )).calls;
          expect(deniedOnly.map((c) => c.call_id)).toEqual([askStarted.call_id]);
          const runningOrDenied = (yield* decodeList(
            (yield* aliceA.callTool("hub_call_list", { status: ["running", "denied"] })).structuredContent,
          )).calls;
          expect(runningOrDenied.map((c) => c.call_id)).toEqual(expect.arrayContaining([c3, askStarted.call_id]));
          expect(runningOrDenied.map((c) => c.call_id)).not.toContain(c1);

          // Same user, DIFFERENT launch/session cannot list, read, wait, or watch session-a's calls
          expect((yield* decodeList((yield* aliceB.callTool("hub_call_list", {})).structuredContent)).calls).toEqual(
            [],
          );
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

          // Different user cannot list, read, wait, or watch alice's calls
          expect((yield* decodeList((yield* bobClient.callTool("hub_call_list", {})).structuredContent)).calls).toEqual(
            [],
          );
          expect((yield* bobClient.callTool("hub_call_status", { call_id: c1 }).pipe(Effect.flip)).message).toContain(
            "No background call",
          );

          yield* slow.release("w3");
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "delivers signed webhooks with retries, fires immediately if already settled, and enforces HTTPS + SSRF + DNS rebinding",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const ctx = yield* Layer.build(buildServer(TestDatabase.layer, boundary));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { userId, membership, secret } = yield* TestServer.harness("webhooks");
          yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
          const client = yield* TestServer.connect(secret);

          // 1. SSRF and scheme rejections at registration time (including loopback despite AGX_HUB_ALLOWED_NETWORKS)
          const badCall = (yield* decodeDetached(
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
          ]) {
            const err = yield* client
              .callTool("hub_call_watch", { call_id: badCall, callback_url: badUrl })
              .pipe(Effect.flip);
            expect(err.message).toMatch(/https|refused/i);
          }

          // 2. Signed webhook on settlement, secret sealed in DB
          const signedSecret = "whsec-super-secret-value";
          const watchReg = yield* decodeWatch(
            (yield* client.callTool("hub_call_watch", {
              call_id: badCall,
              callback_url: "https://hooks.example.com/signed",
              secret: signedSecret,
            })).structuredContent,
          );
          expect(watchReg).toMatchObject({
            call_id: badCall,
            callback_url: "https://hooks.example.com/signed",
            status: "pending",
          });
          const [watchRow] = yield* sql<{ sealed_secret: Uint8Array }>`
            SELECT sealed_secret FROM background_call_watches WHERE id = ${watchReg.watch_id}
          `;
          expect(new TextDecoder().decode(watchRow?.sealed_secret)).not.toContain(signedSecret);

          yield* slow.release("ssrf");
          const delivered = yield* waitForWebhooks(boundary, 1);
          const firstHook = delivered[0];
          if (firstHook === undefined) {
            return yield* Effect.die("missing first webhook");
          }
          expect(firstHook.url).toBe("https://hooks.example.com/signed");
          expect(firstHook.payload).toMatchObject({
            call_id: badCall,
            server: "slow",
            tool: "work",
            status: "completed",
            result: { content: [{ type: "text", text: "done: ssrf" }] },
          });
          expect(Predicate.isString(firstHook.payload?.settled_at)).toBe(true);
          expect(yield* verifyHmacSha256(signedSecret, firstHook.rawBody, firstHook.signature)).toBe(true);
          expect(yield* verifyHmacSha256("wrong-secret", firstHook.rawBody, firstHook.signature)).toBe(false);

          // 3. Watching an ALREADY settled call POSTs immediately
          yield* client.callTool("hub_call_watch", {
            call_id: badCall,
            callback_url: "https://hooks.example.com/already-done",
          });
          const afterImmediate = yield* waitForWebhooks(boundary, 2);
          expect(afterImmediate[1]?.url).toBe("https://hooks.example.com/already-done");
          expect(afterImmediate[1]?.signature).toBeNull();
          expect(afterImmediate[1]?.payload).toMatchObject({ call_id: badCall, status: "completed" });

          // 4. Retries with exponential backoff: fail twice with 500, succeed on 3rd
          yield* Ref.set(boundary.responder, (url, attempt) => {
            if (url.endsWith("/flaky")) {
              return attempt < 3 ? new Response("err", { status: 500 }) : new Response("ok", { status: 200 });
            }
            if (url.endsWith("/always-down")) {
              return new Response("down", { status: 503 });
            }
            if (url.endsWith("/redirect-http")) {
              return new Response(null, { status: 302, headers: { location: "http://hooks.example.com/leaked" } });
            }
            return new Response("ok", { status: 200 });
          });

          yield* client.callTool("hub_call_watch", {
            call_id: badCall,
            callback_url: "https://hooks.example.com/flaky",
          });
          yield* waitForWatchAttempts(client, badCall, "https://hooks.example.com/flaky", 1);
          yield* TestClock.adjust("5 seconds");
          yield* waitForWatchAttempts(client, badCall, "https://hooks.example.com/flaky", 2);
          yield* TestClock.adjust("15 seconds");
          const flakyWatch = yield* waitForWatchAttempts(client, badCall, "https://hooks.example.com/flaky", 3);
          expect(flakyWatch).toMatchObject({ status: "delivered", attempts: 3, last_status_code: 200 });

          // 5. Exhausts bounded retries -> delivery status becomes `failed`
          yield* client.callTool("hub_call_watch", {
            call_id: badCall,
            callback_url: "https://hooks.example.com/always-down",
          });
          yield* waitForWatchAttempts(client, badCall, "https://hooks.example.com/always-down", 1);
          for (const [index, delay] of BackgroundCalls.webhookRetryDelays.entries()) {
            yield* TestClock.adjust(delay);
            yield* waitForWatchAttempts(client, badCall, "https://hooks.example.com/always-down", index + 2);
          }
          const downWatch = yield* waitForWatchAttempts(
            client,
            badCall,
            "https://hooks.example.com/always-down",
            BackgroundCalls.webhookRetryDelays.length + 1,
          );
          expect(downWatch).toMatchObject({
            status: "failed",
            attempts: BackgroundCalls.webhookRetryDelays.length + 1,
            last_status_code: 503,
          });

          // 6. DNS rebinding at delivery time is blocked by NetworkGuard
          const beforeRebindCount = (yield* Ref.get(boundary.received)).length;
          const rebindCall = (yield* decodeDetached(
            (yield* client.callTool("hub_call_start", { server: "slow", tool: "work", arguments: { key: "rebind" } }))
              .structuredContent,
          )).call_id;
          yield* client.callTool("hub_call_watch", {
            call_id: rebindCall,
            callback_url: "https://rebind.example.com/cb",
          });
          yield* boundary.setRebindTarget("127.0.0.1");
          yield* slow.release("rebind");
          yield* client.callTool("hub_call_wait", { call_ids: [rebindCall], timeout_seconds: 10 });
          const rebindWatch = yield* waitForWatchAttempts(client, rebindCall, "https://rebind.example.com/cb", 1);
          expect((yield* Ref.get(boundary.received)).length).toBe(beforeRebindCount);
          expect(String(rebindWatch.last_error)).toContain("127.0.0.1");

          // 7. Redirect to HTTP is blocked
          yield* client.callTool("hub_call_watch", {
            call_id: badCall,
            callback_url: "https://redirect.example.com/redirect-http",
          });
          const redirectWatch = yield* waitForWatchAttempts(
            client,
            badCall,
            "https://redirect.example.com/redirect-http",
            1,
          );
          expect(String(redirectWatch.last_error)).toContain("https");
          expect((yield* Ref.get(boundary.received)).some((r) => r.url.startsWith("http://"))).toBe(false);
        }).pipe(Effect.provide(ctx));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "survives restart for pending_approval, fails running calls without re-running them, and cleans up after retention",
    () =>
      Effect.gen(function* () {
        const slow = yield* makeSlowUpstream;
        const boundary = yield* makeWebhookBoundary;
        const upstreamCtx = yield* Layer.build(FakeUpstreams.layer);
        const fakeOrigin = yield* FakeUpstreams.Origin.pipe(Effect.provide(upstreamCtx));
        const dbCtx = yield* Layer.build(TestDatabase.layer);
        const sharedDb = Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient.pipe(Effect.provide(dbCtx)));

        // Server instance #1
        const scope1 = yield* Scope.make();
        const ctx1 = yield* Layer.buildWithScope(buildServer(sharedDb, boundary), scope1);
        const { member, secret, runningCallId, pendingCallId, pendingApprovalId } = yield* Effect.gen(function* () {
          const approvals = yield* Approvals.Approvals;
          const { userId, membership, member, secret } = yield* TestServer.harness("restart");
          yield* addMcpServer(membership, userId, "slow", `${slow.origin}/up/slow/mcp`);
          yield* addMcpServer(membership, userId, "alpha", `${fakeOrigin}/up/alpha/mcp`, {
            policy: { default: "ask", tools: {} },
          });
          const client = yield* TestServer.connect(secret);

          const running = yield* decodeDetached(
            (yield* client.callTool("hub_call_start", {
              server: "slow",
              tool: "work",
              arguments: { key: "mid-flight" },
            })).structuredContent,
          );
          yield* slow.started("mid-flight");
          yield* client.callTool("hub_call_watch", {
            call_id: running.call_id,
            callback_url: "https://hooks.example.com/abandoned",
          });

          const pending = yield* decodeDetached(
            (yield* client.callTool("alpha__echo", { text: "after-restart" })).structuredContent,
          );
          const [apv] = yield* approvals.list(member);
          if (apv === undefined) {
            return yield* Effect.die("missing restart approval");
          }
          yield* client.callTool("hub_call_watch", {
            call_id: pending.call_id,
            callback_url: "https://hooks.example.com/survived",
          });

          return {
            member,
            secret,
            runningCallId: running.call_id,
            pendingCallId: pending.call_id,
            pendingApprovalId: apv.id,
          };
        }).pipe(Effect.provide(ctx1), Effect.scoped);

        expect(yield* slow.invocations("mid-flight")).toBe(1);
        // Shut down server instance #1 (simulates hub restart)
        yield* Scope.close(scope1, Exit.void);

        // Server instance #2 over the SAME database
        const ctx2 = yield* Layer.build(buildServer(sharedDb, boundary));
        yield* Effect.gen(function* () {
          const grants = yield* AccessGrants.AccessGrants;
          const worker = yield* BackgroundCallWorker.BackgroundCallWorker;
          const client = yield* TestServer.connect(secret);

          // 1. Mid-execution `running` call settled as `failed` and was NOT re-run
          expect(
            yield* decodeDetail(
              (yield* client.callTool("hub_call_status", { call_id: runningCallId })).structuredContent,
            ),
          ).toMatchObject({
            call_id: runningCallId,
            status: "failed",
            error: BackgroundCalls.restartErrorMessage,
          });
          expect(yield* slow.invocations("mid-flight")).toBe(1);
          const hooks1 = yield* waitForWebhooks(boundary, 1);
          expect(hooks1[0]?.payload).toMatchObject({
            call_id: runningCallId,
            status: "failed",
            error: BackgroundCalls.restartErrorMessage,
          });

          // 2. `pending_approval` call survived restart and executes when approved on instance #2
          expect(
            yield* decodeDetail(
              (yield* client.callTool("hub_call_status", { call_id: pendingCallId })).structuredContent,
            ),
          ).toMatchObject({
            call_id: pendingCallId,
            status: "pending_approval",
          });
          yield* grants.decide(member, pendingApprovalId, { approve: true, grant: "once" });
          const completed = yield* waitForCallStatus(client, pendingCallId, "completed");
          expect(completed).toMatchObject({
            call_id: pendingCallId,
            status: "completed",
            result: { content: [{ type: "text", text: "alpha: after-restart" }] },
          });
          const hooks2 = yield* waitForWebhooks(boundary, 2);
          expect(hooks2[1]?.payload).toMatchObject({
            call_id: pendingCallId,
            status: "completed",
            result: { content: [{ type: "text", text: "alpha: after-restart" }] },
          });

          // 3. Ungraceful crash recovery via expired lease
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const expiredLease = DateTime.toDateUtc(DateTime.subtract(now, { minutes: 2 }));
          const [ctxRow] = yield* sql<{
            id: string;
            client_id: string;
          }>`SELECT id, client_id FROM mcp_contexts LIMIT 1`;
          if (ctxRow === undefined) {
            return yield* Effect.die("missing mcp_contexts row");
          }
          yield* sql`
            INSERT INTO background_calls
              (id, organization_id, user_id, client_id, context_id, kind, server, tool, status,
               owner_instance_id, lease_expires_at, started_at)
            VALUES ('cal_crashed_1', ${member.membership.id}, ${member.userId}, ${ctxRow.client_id}, ${ctxRow.id},
                    'upstream', 'slow', 'work', 'running', 'dead-instance', ${expiredLease}, ${expiredLease})
          `;
          yield* worker.reconcile;
          expect(
            yield* decodeDetail(
              (yield* client.callTool("hub_call_status", { call_id: "cal_crashed_1" })).structuredContent,
            ),
          ).toMatchObject({
            call_id: "cal_crashed_1",
            status: "failed",
            error: BackgroundCalls.restartErrorMessage,
          });

          // 4. Cleanup retention deletes old settled background calls while keeping fresh and active ones
          yield* TestClock.adjust("8 days");
          const cleanup = yield* makeCleanup({ ...Cleanup.defaults, backgroundCallRetention: Duration.days(7) });
          const report = yield* cleanup.runOnce;
          expect(report?.backgroundCalls).toBeGreaterThanOrEqual(3);
          expect(
            (yield* client.callTool("hub_call_status", { call_id: runningCallId }).pipe(Effect.flip)).message,
          ).toContain("No background call");
          const freshCall = (yield* decodeDetached(
            (yield* client.callTool("alpha__echo", { text: "stay-alive" })).structuredContent,
          )).call_id;
          expect(yield* cleanup.runOnce).toMatchObject({ backgroundCalls: 0 });
          expect(
            yield* decodeDetail((yield* client.callTool("hub_call_status", { call_id: freshCall })).structuredContent),
          ).toMatchObject({
            call_id: freshCall,
            status: "pending_approval",
          });
        }).pipe(Effect.provide(ctx2), Effect.scoped);
      }).pipe(Effect.scoped),
  );
});
