import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as Approval from "@agx-hub/domain/Approval";
import type * as McpClient from "@agx-hub/mcp/McpClient";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as AccessGrants from "../src/AccessGrants.ts";
import * as Configuration from "../src/Configuration.ts";
import * as Approvals from "../src/Approvals.ts";
import * as AuditLog from "../src/AuditLog.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? String(block["text"]) : "")).join("\n");

/** Longer than the wait, so the client never gives up first: the server decides how a wait ends. */
const callTimeout = "1 hour";

const eras = ["auto", "legacy"] as const;

/** Creates an MCP server resource whose tools all ask first, and turns it on for the whole organization. */
const addAskServer = Effect.fn("addAskServer")(function* (membership: Session.Membership, userId: Session.UserId) {
  const configuration = yield* Configuration.Configuration;
  const url = yield* FakeUpstreams.Origin;
  yield* TestServer.createResource(
    membership.id,
    {
      id: rid("gated"),
      name: "Server gated",
      description: "",
      spec: Resource.ResourceSpec.cases.McpServer.make({
        url: `${url}/up/alpha/mcp`,
        auth: [Resource.McpAuthMethod.cases.None.make({})],
        policy: { default: "ask", tools: {} },
      }),
    },
    null,
  );
  yield* configuration.createRule(membership, userId, {
    name: "Enable gated",
    owner: Rule.Owner.cases.Org.make({}),
    on: [Bundle.Item.cases.Resource.make({ resourceId: rid("gated") })],
    mode: "default",
  });
});

/** The newest approval of the member once it is in `status`; polls, since the call that asks for it runs elsewhere. */
const approvalIn = (member: MemberAccess.Member, status: Approval.ApprovalStatus) =>
  Effect.gen(function* () {
    const approvals = yield* Approvals.Approvals;
    for (let attempt = 0; attempt < 500; attempt++) {
      const [newest] = yield* approvals.list(member);
      if (newest?.status === status) {
        return newest;
      }
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`no approval became ${status}`);
  });

/** The member's audit outcomes, newest first, once there are `count` of them. */
const outcomes = (member: MemberAccess.Member, count: number) =>
  Effect.gen(function* () {
    const auditLog = yield* AuditLog.AuditLog;
    for (let attempt = 0; attempt < 500; attempt++) {
      const entries = yield* auditLog.list(member, 50);
      if (entries.length >= count) {
        return entries.map((entry) => entry.outcome);
      }
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(`fewer than ${count} calls were recorded`);
  });

/** Starts a call of `gated__echo` that waits for approval, collecting the log messages it sends meanwhile. */
const waitingCall = (client: McpClient.McpClient["Service"], text: string) =>
  Effect.gen(function* () {
    const logs = yield* Ref.make<ReadonlyArray<string>>([]);
    const fiber = yield* Effect.forkChild(
      client.callTool(
        "gated__echo",
        { text },
        {
          timeout: callTimeout,
          onLog: (message) => Ref.update(logs, (all) => [...all, String(message.data)]),
        },
      ),
    );
    return { fiber, logs };
  });

describe("calls waiting for approval in the web app", () => {
  it.layer(
    TestServer.layerWith({}, { backgroundAfter: Duration.minutes(5) }).pipe(Layer.provideMerge(FakeUpstreams.layer)),
  )((it) => {
    for (const versionNegotiation of eras) {
      it.effect(`run once when approved while they wait (${versionNegotiation})`, () =>
        Effect.gen(function* () {
          const grants = yield* AccessGrants.AccessGrants;
          const { userId, membership, member, secret } = yield* TestServer.harness(`wait-${versionNegotiation}`);
          yield* addAskServer(membership, userId);
          const client = yield* TestServer.connect(secret, { versionNegotiation });

          const { fiber, logs } = yield* waitingCall(client, "a");
          const pending = yield* approvalIn(member, "pending");
          yield* grants.decide(member, pending.id, { approve: true, grant: "once" });
          expect(textOf(yield* Fiber.join(fiber))).toBe("alpha: a");
          expect(yield* Ref.get(logs)).toEqual([
            `Waiting for approval: http://localhost:4380/approvals?id=${pending.id}`,
          ]);

          // it ran on the approval, which is used up: the next identical call asks anew
          expect((yield* Approvals.Approvals.use((approvals) => approvals.list(member)))[0]?.status).toBe("used");
          expect(yield* outcomes(member, 1)).toEqual(["ok"]);
        }).pipe(Effect.scoped),
      );
    }

    it.effect("refuse when denied while they wait", () =>
      Effect.gen(function* () {
        const grants = yield* AccessGrants.AccessGrants;
        const { userId, membership, member, secret } = yield* TestServer.harness("wait-deny");
        yield* addAskServer(membership, userId);
        const client = yield* TestServer.connect(secret);

        const { fiber } = yield* waitingCall(client, "b");
        const pending = yield* approvalIn(member, "pending");
        yield* grants.decide(member, pending.id, { approve: false });
        const refused = yield* Fiber.join(fiber).pipe(Effect.flip);
        expect(refused.message).toContain("denied");
        expect(yield* outcomes(member, 1)).toEqual(["denied"]);
      }).pipe(Effect.scoped),
    );

    it.effect("detach to pending_approval when no decision comes in time, and execute when approved later", () =>
      Effect.gen(function* () {
        const grants = yield* AccessGrants.AccessGrants;
        const { userId, membership, member, secret } = yield* TestServer.harness("wait-late");
        yield* addAskServer(membership, userId);
        const client = yield* TestServer.connect(secret);

        const { fiber } = yield* waitingCall(client, "c");
        const pending = yield* approvalIn(member, "pending");
        yield* TestClock.adjust("5 minutes");
        const late = yield* Fiber.join(fiber);
        expect(late.isError).not.toBe(true);
        expect(late.structuredContent).toMatchObject({
          status: "pending_approval",
          server: "gated",
          tool: "echo",
          approval_url: `http://localhost:4380/approvals?id=${pending.id}`,
        });
        expect(textOf(late)).toContain(`http://localhost:4380/approvals?id=${pending.id}`);
        expect(yield* outcomes(member, 1)).toEqual(["approval_required"]);

        // SAFETY: detached tool result carries `call_id` in structuredContent.
        const callId = (late.structuredContent as { call_id: string }).call_id;
        yield* grants.decide(member, pending.id, { approve: true, grant: "once" });
        const waited = yield* client.callTool("hub_call_wait", { call_ids: [callId], timeout_seconds: 10 });
        expect(waited.structuredContent).toMatchObject({
          timed_out: false,
          calls: [
            {
              call_id: callId,
              status: "completed",
              result: { content: [{ type: "text", text: "alpha: c" }] },
            },
          ],
        });
        expect((yield* approvalIn(member, "used")).id).toBe(pending.id);
      }).pipe(Effect.scoped),
    );

    for (const versionNegotiation of eras) {
      it.effect(`stop waiting when the client cancels, and keep the approval for a retry (${versionNegotiation})`, () =>
        Effect.gen(function* () {
          const grants = yield* AccessGrants.AccessGrants;
          const { userId, membership, member, secret } = yield* TestServer.harness(`wait-cancel-${versionNegotiation}`);
          yield* addAskServer(membership, userId);
          const client = yield* TestServer.connect(secret, { versionNegotiation });

          const { fiber } = yield* waitingCall(client, "d");
          const pending = yield* approvalIn(member, "pending");
          yield* Fiber.interrupt(fiber);
          expect(yield* outcomes(member, 1)).toEqual(["cancelled"]);

          // approving afterwards runs nothing by itself; the retry uses it
          yield* grants.decide(member, pending.id, { approve: true, grant: "once" });
          expect((yield* approvalIn(member, "approved")).id).toBe(pending.id);
          expect(textOf(yield* client.callTool("gated__echo", { text: "d" }, { timeout: callTimeout }))).toBe(
            "alpha: d",
          );
          expect(yield* outcomes(member, 2)).toEqual(["ok", "cancelled"]);
        }).pipe(Effect.scoped),
      );
    }

    it.effect("wait in the web app when the client cancels the elicitation instead of answering it", () =>
      Effect.gen(function* () {
        const grants = yield* AccessGrants.AccessGrants;
        const { userId, membership, member, secret } = yield* TestServer.harness("wait-dismissed");
        yield* addAskServer(membership, userId);
        const asked = yield* Ref.make(0);
        const client = yield* TestServer.connect(secret, {
          elicitation: () =>
            Effect.as(
              Ref.update(asked, (count) => count + 1),
              { action: "cancel" as const },
            ),
        });

        const { fiber } = yield* waitingCall(client, "e");
        const pending = yield* approvalIn(member, "pending");
        expect(yield* Ref.get(asked)).toBe(1);
        yield* grants.decide(member, pending.id, { approve: true, grant: "once" });
        expect(textOf(yield* Fiber.join(fiber))).toBe("alpha: e");
      }).pipe(Effect.scoped),
    );

    it.effect("wait for an access request, and answer what was granted", () =>
      Effect.gen(function* () {
        const grants = yield* AccessGrants.AccessGrants;
        const configuration = yield* Configuration.Configuration;
        const url = yield* FakeUpstreams.Origin;
        const { userId, membership, member, secret } = yield* TestServer.harness("wait-access");
        yield* TestServer.createResource(
          membership.id,
          {
            id: rid("alpha"),
            name: "Server alpha",
            description: "",
            spec: Resource.ResourceSpec.cases.McpServer.make({
              url: `${url}/up/alpha/mcp`,
              auth: [Resource.McpAuthMethod.cases.None.make({})],
              policy: Resource.defaultPolicy,
            }),
          },
          null,
        );
        yield* configuration.createRule(membership, userId, {
          name: "Offer alpha",
          owner: Rule.Owner.cases.Org.make({}),
          offer: [Bundle.Item.cases.Resource.make({ resourceId: rid("alpha") })],
          mode: "default",
        });
        const client = yield* TestServer.connect(secret);

        const asking = yield* Effect.forkChild(
          client.callTool("hub_request_access", { resource: "alpha", reason: "to echo" }, { timeout: callTimeout }),
        );
        const pending = yield* approvalIn(member, "pending");
        yield* grants.decide(member, pending.id, { approve: true, grant: "session" });
        expect(textOf(yield* Fiber.join(asking))).toContain("The user allowed Server alpha for this session");
        expect(
          textOf(yield* client.callTool("hub_call_tool", { server: "alpha", tool: "echo", arguments: { text: "hi" } })),
        ).toBe("alpha: hi");
      }).pipe(Effect.scoped),
    );

    it.effect("wait for a destructive management change, and apply it once when approved", () =>
      Effect.gen(function* () {
        const grants = yield* AccessGrants.AccessGrants;
        const configuration = yield* Configuration.Configuration;
        const org = { id: "org-wait-apply", name: "Wait apply", role: "owner" as const };
        const owner = yield* TestServer.harness("wait-apply-owner", { organization: org, manage: true });
        const client = yield* TestServer.connect(owner.secret);
        yield* client.callTool("hub_apply", {
          changes: [
            {
              op: "create_resource",
              id: "gone",
              name: "Gone",
              spec: Resource.ResourceSpec.cases.Instructions.make({ content: "x", order: 500 }),
            },
          ],
        });

        const deleting = yield* Effect.forkChild(
          client.callTool("hub_apply", { changes: [{ op: "delete_resource", id: "gone" }] }, { timeout: callTimeout }),
        );
        const pending = yield* approvalIn(owner.member, "pending");
        expect(pending).toMatchObject({ resourceId: null, tool: "hub_apply" });
        expect((yield* configuration.visibleResources(owner.member)).map((resource) => resource.id)).toContain("gone");
        yield* grants.decide(owner.member, pending.id, { approve: true, grant: "once" });
        const deleted = yield* Fiber.join(deleting);
        expect(deleted.structuredContent).toMatchObject({ applied: [{ op: "delete_resource", id: "gone" }] });
        expect((yield* configuration.visibleResources(owner.member)).map((resource) => resource.id)).not.toContain(
          "gone",
        );
        expect((yield* approvalIn(owner.member, "used")).id).toBe(pending.id);
      }).pipe(Effect.scoped),
    );
  });
});
