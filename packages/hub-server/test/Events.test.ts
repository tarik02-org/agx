import * as Bundle from "@agx-hub/domain/Bundle";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as McpClient from "@agx-hub/mcp/McpClient";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Configuration from "../src/Configuration.ts";
import * as Organizations from "../src/Organizations.ts";
import * as FakeEvents from "./FakeEvents.ts";
import * as TestServer from "./TestServer.ts";

/** A harness connecting to agx hub's `/mcp` with an API token. */
// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? String(block["text"]) : "")).join("\n");

const reviewTemplate = "Review {{url}} with a focus on {{focus}}. Ignore {{unknown}}.";

/** An owner of a new organization with an API token, gamma and delta selected, and a prompt of agx hub's own. */
const setup = Effect.fn("setup")(function* (prefix: string, gammaTimeoutSeconds?: number) {
  const organizations = yield* Organizations.Organizations;
  const configuration = yield* Configuration.Configuration;
  const userId = yield* TestServer.seedUser(`${prefix}-owner`, {
    organization: { id: `org-${prefix}`, name: prefix, role: "owner" },
  });
  const membership = yield* organizations.membership(userId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
  const created = yield* TestServer.createToken(
    userId,
    {
      name: "agent",
      client: Client.ClientChoice.cases.New.make({ name: `${prefix}-laptop` }),
    },
    membership.id,
  );
  const url = yield* FakeEvents.FakeOrigin;
  const add = (id: string, spec: Resource.ResourceSpec) =>
    Effect.gen(function* () {
      yield* TestServer.createResource(
        membership.id,
        {
          id: rid(id),
          name: `Resource ${id}`,
          description: "",
          spec,
        },
        null,
      );
      yield* configuration.createRule(membership, userId, {
        name: `Enable ${id}`,
        owner: Rule.Owner.cases.Org.make({}),
        on: [Bundle.Item.cases.Resource.make({ resourceId: rid(id) })],
        mode: "default",
      });
    });
  const server = (path: string, callTimeoutSeconds?: number) => {
    const spec = {
      url: `${url}${path}`,
      mode: "native" as const,
      auth: [Resource.McpAuthMethod.cases.None.make({})],
      policy: Resource.defaultPolicy,
    };
    return Resource.ResourceSpec.cases.McpServer.make(
      callTimeoutSeconds === undefined ? spec : { ...spec, callTimeoutSeconds },
    );
  };
  yield* add("gamma", server("/up/gamma/mcp", gammaTimeoutSeconds));
  yield* add("delta", server("/up/delta/mcp"));
  yield* add(
    "review",
    Resource.ResourceSpec.cases.Prompt.make({
      arguments: [
        { name: "url", description: "The pull request", required: true },
        { name: "focus", description: "What to look at", required: false },
      ],
      template: reviewTemplate,
    }),
  );
  return { userId, membership, secret: created.secret, add, server };
});

/** Repeats `trigger` until `received` holds a notification `wanted` accepts: a listen stream opens a little late. */
const untilNotified = (
  trigger: Effect.Effect<void>,
  received: Queue.Queue<McpClient.Notification>,
  wanted: (notification: McpClient.Notification) => boolean,
) =>
  Effect.gen(function* () {
    for (;;) {
      yield* trigger;
      yield* Effect.sleep("100 millis");
      const all = yield* Queue.clear(received);
      const found = all.find(wanted);
      if (found !== undefined) {
        return found;
      }
    }
  }).pipe(Effect.timeout("10 seconds"));

const isList = (list: "tools" | "prompts" | "resources") => (notification: McpClient.Notification) =>
  McpClient.Notification.$is("ListChanged")(notification) && notification.list === list;

const eras = ["auto", "legacy"] as const;

/**
 * The live clock, for the server under test: its timeouts, reconnects and keep-alives run on real time here, as the
 * fake servers' and the SDK's timers do.
 */
const layerLiveClock = Layer.effect(Clock.Clock, TestClock.withLive(Effect.service(Clock.Clock)));

describe("events, prompts and resources through /mcp", () => {
  it.layer(TestServer.layer.pipe(Layer.provideMerge(FakeEvents.layer), Layer.provide(layerLiveClock)))((it) => {
    for (const versionNegotiation of eras) {
      describe(`${versionNegotiation} clients`, () => {
        it.effect(
          "serves agx hub's prompts and the upstream servers' prompts and resources, namespaced",
          () =>
            Effect.gen(function* () {
              const { secret } = yield* setup(`pr-${versionNegotiation}`);
              const client = yield* TestServer.connect(secret, { versionNegotiation });

              const prompts = yield* client.listPrompts;
              expect(prompts.map((prompt) => prompt.name)).toEqual(["review", "delta__summarize", "gamma__summarize"]);
              expect(prompts[0]).toMatchObject({
                title: "Resource review",
                arguments: [
                  { name: "url", required: true },
                  { name: "focus", required: false },
                ],
              });
              const review = yield* client.getPrompt("review", { url: "https://example.com/pr/1" });
              expect(review.messages).toEqual([
                {
                  role: "user",
                  content: {
                    type: "text",
                    text: "Review https://example.com/pr/1 with a focus on . Ignore {{unknown}}.",
                  },
                },
              ]);
              const missing = yield* client.getPrompt("review", {}).pipe(Effect.flip);
              expect(missing).toMatchObject({ code: -32_602 });
              expect(missing.message).toContain("needs url");
              const gamma = yield* client.getPrompt("gamma__summarize", { topic: "mcp" });
              expect(gamma.messages[0]?.content).toEqual({ type: "text", text: "gamma: summarize mcp" });
              const delta = yield* client.getPrompt("delta__summarize", { topic: "mcp" });
              expect(delta.messages[0]?.content).toEqual({ type: "text", text: "delta: summarize mcp" });
              const completion = yield* client.complete(
                { type: "ref/prompt", name: "gamma__summarize" },
                { name: "topic", value: "ma", context: {} },
              );
              expect(completion.values).toEqual(["mail", "maps"]);

              const resources = yield* client.listResources;
              expect(resources.map((resource) => resource.uri)).toEqual([
                "agx-hub+delta:notes://today",
                "agx-hub+gamma:notes://today",
              ]);
              expect((yield* client.listResourceTemplates).map((template) => template.uriTemplate)).toEqual([
                "agx-hub+gamma:notes://{day}",
              ]);
              expect(yield* client.readResource("agx-hub+delta:notes://today")).toEqual([
                { uri: "agx-hub+delta:notes://today", mimeType: "text/plain", text: "delta notes for today" },
              ]);
              expect(yield* client.readResource("agx-hub+gamma:notes://monday")).toEqual([
                { uri: "agx-hub+gamma:notes://monday", mimeType: "text/plain", text: "gamma notes for monday" },
              ]);
              const unknown = yield* client.readResource("agx-hub+gamma:other://x").pipe(Effect.flip);
              expect(unknown).toMatchObject({ code: -32_602 });
            }).pipe(Effect.scoped, TestClock.withLive),
          30_000,
        );

        it.effect(
          "forwards an upstream call's progress and log messages to the caller",
          () =>
            Effect.gen(function* () {
              const { secret } = yield* setup(`pg-${versionNegotiation}`);
              const client = yield* TestServer.connect(secret, { versionNegotiation });
              const progress: Array<McpSchema.Progress> = [];
              const logs: Array<McpSchema.LogMessage> = [];
              const result = yield* client.callTool(
                "gamma__report",
                {},
                {
                  onProgress: (update) => Effect.sync(() => progress.push(update)),
                  onLog: (message) => Effect.sync(() => logs.push(message)),
                },
              );
              expect(textOf(result)).toBe("reported");
              expect(progress).toEqual([
                { progress: 1, total: 2, message: "first half" },
                { progress: 2, total: 2 },
              ]);
              expect(logs).toEqual([{ level: "info", logger: "gamma", data: "halfway there" }]);
            }).pipe(Effect.scoped, TestClock.withLive),
          30_000,
        );

        it.effect(
          "cancels the upstream call when the caller cancels its call",
          () =>
            Effect.gen(function* () {
              const fake = yield* FakeEvents.FakeEvents;
              const { secret } = yield* setup(`cn-${versionNegotiation}`);
              const client = yield* TestServer.connect(secret, { versionNegotiation });
              const id = `cancel-${versionNegotiation}`;
              const call = yield* Effect.forkChild(client.callTool("gamma__hang", { id }));
              expect(yield* Queue.take(fake.started)).toBe(id);
              yield* Fiber.interrupt(call);
              expect(yield* Queue.take(fake.cancelled).pipe(Effect.timeout("10 seconds"))).toBe(id);
            }).pipe(Effect.scoped, TestClock.withLive),
          30_000,
        );

        it.effect(
          "tells a listening client when an upstream server's tools change, and lists the new ones",
          () =>
            Effect.gen(function* () {
              const fake = yield* FakeEvents.FakeEvents;
              const { secret } = yield* setup(`lc-${versionNegotiation}`);
              const received = yield* Queue.unbounded<McpClient.Notification>();
              const client = yield* TestServer.connect(secret, {
                versionNegotiation,
                onNotification: (notification) => Queue.offer(received, notification),
              });
              expect((yield* client.listTools).map((tool) => tool.name)).not.toContain("gamma__extra");
              yield* Ref.set(fake.extraTool, true);
              yield* untilNotified(fake.gamma.toolsChanged, received, isList("tools"));
              expect((yield* client.listTools).map((tool) => tool.name)).toContain("gamma__extra");
              yield* Ref.set(fake.extraTool, false);
              yield* untilNotified(fake.gamma.toolsChanged, received, isList("tools"));
              expect((yield* client.listTools).map((tool) => tool.name)).not.toContain("gamma__extra");
              // The other upstream server is listened to as well.
              yield* untilNotified(fake.delta.promptsChanged, received, isList("prompts"));
            }).pipe(Effect.scoped, TestClock.withLive),
          30_000,
        );

        it.effect(
          "tells a listening client when the organization's configuration changes",
          () =>
            Effect.gen(function* () {
              const configuration = yield* Configuration.Configuration;
              const { secret, membership } = yield* setup(`cf-${versionNegotiation}`);
              const received = yield* Queue.unbounded<McpClient.Notification>();
              yield* TestServer.connect(secret, {
                versionNegotiation,
                onNotification: (notification) => Queue.offer(received, notification),
              });
              let n = 0;
              const change = Effect.suspend(() => {
                n += 1;
                return TestServer.createResource(
                  membership.id,
                  {
                    id: rid(`note-${n}`),
                    name: `Note ${n}`,
                    description: "",
                    spec: Resource.ResourceSpec.cases.Instructions.make({ content: "Be brief.", order: 500 }),
                  },
                  null,
                ).pipe(Effect.orDie, Effect.asVoid, Effect.provideService(Configuration.Configuration, configuration));
              });
              yield* untilNotified(change, received, isList("prompts"));
            }).pipe(Effect.scoped, TestClock.withLive),
          30_000,
        );
      });
    }

    it.effect(
      "times an upstream call out after the server's call timeout and cancels it upstream",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakeEvents.FakeEvents;
          const { secret } = yield* setup("timeout", 1);
          const client = yield* TestServer.connect(secret);
          const error = yield* client.callTool("gamma__hang", { id: "slow" }).pipe(Effect.flip);
          expect(error.message).toContain("did not answer hang within 1 seconds");
          expect(yield* Queue.take(fake.started)).toBe("slow");
          expect(yield* Queue.take(fake.cancelled).pipe(Effect.timeout("10 seconds"))).toBe("slow");
          const sql = yield* SqlClient.SqlClient;
          const calls = yield* sql<{ readonly outcome: string }>`SELECT outcome FROM audit_events WHERE tool = 'hang'`;
          expect(calls.map((call) => call.outcome)).toContain("timed_out");
        }).pipe(Effect.scoped, TestClock.withLive),
      30_000,
    );

    it.effect(
      "delivers updates of a subscribed upstream resource under its proxied URI",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakeEvents.FakeEvents;
          const { secret } = yield* setup("sub");
          const received = yield* Queue.unbounded<McpClient.Notification>();
          const client = yield* TestServer.connect(secret, {
            onNotification: (notification) => Queue.offer(received, notification),
          });
          expect(client.supportsSubscriptions).toBe(true);
          yield* client.subscribeResource("agx-hub+gamma:notes://today");
          const update = yield* untilNotified(
            fake.gamma.resourceUpdated("notes://today"),
            received,
            McpClient.Notification.$is("ResourceUpdated"),
          );
          expect(update).toEqual(McpClient.Notification.ResourceUpdated({ uri: "agx-hub+gamma:notes://today" }));
        }).pipe(Effect.scoped, TestClock.withLive),
      30_000,
    );

    it.effect(
      "tells the other connections of a credential when one sets a new context",
      () =>
        Effect.gen(function* () {
          const { secret } = yield* setup("ctx");
          const received = yield* Queue.unbounded<McpClient.Notification>();
          yield* TestServer.connect(secret, { onNotification: (notification) => Queue.offer(received, notification) });
          const other = yield* TestServer.connect(secret, { versionNegotiation: "legacy" });
          yield* untilNotified(
            Effect.asVoid(Effect.orDie(other.callTool("hub_set_context", { path: "/work/agx-hub" }))),
            received,
            isList("tools"),
          );
        }).pipe(Effect.scoped, TestClock.withLive),
      30_000,
    );
  });
});
