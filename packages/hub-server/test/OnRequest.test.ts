import * as Bundle from "@agx-hub/domain/Bundle";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Approval from "@agx-hub/domain/Approval";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpClient from "@agx-hub/mcp/McpClient";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as AccessGrants from "../src/AccessGrants.ts";
import * as Cleanup from "../src/Cleanup.ts";
import { makeCleanup } from "../src/CleanupLive.ts";
import * as Configuration from "../src/Configuration.ts";
import * as McpContexts from "../src/McpContexts.ts";
import * as Approvals from "../src/Approvals.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? String(block["text"]) : "")).join("\n");

const toolNames = (client: McpClient.McpClient["Service"]) =>
  Effect.map(client.listTools, (tools) => tools.map((tool) => tool.name));

/** An owner of a new organization `org-<prefix>` with an API token on a new client. */
const setup = (prefix: string) =>
  TestServer.harness(`${prefix}-owner`, {
    organization: { id: `org-${prefix}`, name: prefix, role: "owner" },
    client: `${prefix}-laptop`,
  });

/** The fake `alpha` server (`echo`, `danger`, …) as resource `id`, which the organization offers on request. */
const offerServer = Effect.fn("offerServer")(function* (
  membership: Session.Membership,
  userId: Session.UserId,
  id: string,
  options: { readonly policy?: Resource.McpServerPolicy; readonly action?: Rule.Action } = {},
) {
  const configuration = yield* Configuration.Configuration;
  const url = yield* FakeUpstreams.Origin;
  yield* TestServer.createResource(
    membership.id,
    {
      id: rid(id),
      name: `Server ${id}`,
      description: "Echoes what it is told",
      spec: Resource.ResourceSpec.cases.McpServer.make({
        url: `${url}/up/alpha/mcp`,
        auth: [Resource.McpAuthMethod.cases.None.make({})],
        policy: options.policy ?? Resource.defaultPolicy,
      }),
    },
    null,
  );
  yield* configuration.createRule(membership, userId, {
    owner: Rule.Owner.cases.Org.make({}),
    [Rule.listOf[options.action ?? "request"]]: [Bundle.Item.cases.Resource.make({ resourceId: rid(id) })],
    mode: "default",
  });
});

const ownRules = (member: MemberAccess.Member) =>
  Effect.flatMap(Configuration.Configuration, (configuration) =>
    Effect.map(configuration.listRules(member.membership.id, member.userId), (rules) =>
      rules.filter((rule) => Rule.Owner.guards.User(rule.owner)),
    ),
  );

/** Asks for `id` without elicitation, and answers the access request the Approvals page shows. */
const requestThroughWeb = Effect.fn("requestThroughWeb")(function* (
  client: McpClient.McpClient["Service"],
  member: MemberAccess.Member,
  id: string,
) {
  const approvals = yield* Approvals.Approvals;
  const answer = textOf(yield* client.callTool("hub_request_access", { resource: id, reason: "to echo things" }));
  expect(answer).toContain("http://localhost:4380/approvals?id=apv_");
  const pending = (yield* approvals.list(member)).find(
    (approval) => approval.kind === "access" && approval.status === "pending",
  );
  return pending ?? (yield* Effect.die("no access request"));
});

describe("resources on request", () => {
  it.layer(TestServer.layer.pipe(Layer.provideMerge(FakeUpstreams.layer)))((it) => {
    it.effect("names a server on request without its tools, and opens it for the session from the web app", () =>
      Effect.gen(function* () {
        const grants = yield* AccessGrants.AccessGrants;
        const { userId, membership, member, secret } = yield* setup("web");
        yield* offerServer(membership, userId, "alpha");
        const client = yield* TestServer.connect(secret);

        const before = yield* toolNames(client);
        expect(before).toEqual(expect.arrayContaining(["hub_request_access", "hub_search_tools", "hub_call_tool"]));
        expect(before.filter((name) => name.startsWith("alpha__"))).toEqual([]);
        expect(client.instructions).toContain('- alpha, MCP server "Server alpha": Echoes what it is told');
        const refused = yield* client
          .callTool("hub_call_tool", { server: "alpha", tool: "echo", arguments: {} })
          .pipe(Effect.flip);
        expect(refused.message).toContain("alpha is on request here: call hub_request_access for it first");

        const request = yield* requestThroughWeb(client, member, "alpha");
        expect(request).toMatchObject({
          resourceId: "alpha",
          connection: "default",
          reason: "to echo things",
          place: { tags: ["client:web-laptop"] },
          tool: "",
        });
        // asking again waits on the same request
        yield* client.callTool("hub_request_access", { resource: "alpha", reason: "still" });
        const approvals = yield* Approvals.Approvals;
        expect((yield* approvals.list(member)).filter((approval) => approval.kind === "access")).toHaveLength(1);

        const decided = yield* grants.decide(member, request.id, { approve: true, grant: "session" });
        expect(decided).toMatchObject({ status: "approved", grant: "session" });

        expect(yield* toolNames(client)).toContain("alpha__echo");
        // a harness that did not list tools again still reaches it
        expect(
          textOf(yield* client.callTool("hub_call_tool", { server: "alpha", tool: "echo", arguments: { text: "hi" } })),
        ).toBe("alpha: hi");
        expect(textOf(yield* client.callTool("hub_request_access", { resource: "alpha", reason: "again" }))).toContain(
          "on already",
        );
        // the grant is this session's alone, and wrote no rule
        const other = yield* TestServer.connect(secret, { launch: "other" });
        expect((yield* toolNames(other)).filter((name) => name.startsWith("alpha__"))).toEqual([]);
        expect(yield* ownRules(member)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("tells a resource on request apart from one no rule turns on in hub_explain and hub_get", () =>
      Effect.gen(function* () {
        const { userId, membership } = yield* setup("explain-req");
        yield* offerServer(membership, userId, "alpha");
        const managing = yield* TestServer.createToken(
          userId,
          {
            name: "manager",
            client: Client.ClientChoice.cases.New.make({ name: "explain-req-desk" }),
            manage: true,
          },
          membership.id,
        );
        const client = yield* TestServer.connect(managing.secret);

        const explained = yield* client.callTool("hub_explain", { resource_id: "alpha" });
        expect(explained.structuredContent).toMatchObject({
          resource: { id: "alpha", on: false, on_request: ["default"] },
        });
        // SAFETY: hub_explain answers `resource` with its steps for one resource_id.
        const steps = (explained.structuredContent as { resource: { why: ReadonlyArray<string> } }).resource.why;
        expect(steps.join("\n")).toContain("request");
        expect(steps.join("\n")).not.toContain("No rule turns it on");
        const all = yield* client.callTool("hub_explain", {});
        expect(all.structuredContent).toMatchObject({ on_request: [{ id: "alpha", on_request: ["default"] }] });
        const got = yield* client.callTool("hub_get", { id: "alpha" });
        expect(got.structuredContent).toMatchObject({ item: { on_here: false, on_request_here: ["default"] } });
        // SAFETY: hub_get answers a resource item with its steps.
        expect((got.structuredContent as { item: { why: ReadonlyArray<string> } }).item.why.length).toBeGreaterThan(0);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps one pending approval per call or request, decides it once, and grants each thing once", () =>
      Effect.gen(function* () {
        const approvals = yield* Approvals.Approvals;
        const contexts = yield* McpContexts.McpContexts;
        const { userId, membership, member, clientId } = yield* setup("races");
        yield* offerServer(membership, userId, "alpha");
        const call = {
          organizationId: membership.id,
          userId,
          client: { id: clientId, name: "races" },
          resourceId: rid("alpha"),
          tool: "echo",
        };
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('races', 'races', '[]'::jsonb)`;
        const key = { userId, apiTokenId: null, oauthClientId: "races", clientId, launch: null };
        const contextId = yield* contexts.ensure(key);

        const checks = yield* Effect.all(
          [approvals.check(call, { text: "hi" }, contextId), approvals.check(call, { text: "hi" }, contextId)],
          { concurrency: 2 },
        );
        const ids = checks.map((check) => (Approvals.Check.guards.Pending(check) ? check.approvalId : null));
        expect(ids[0]).not.toBeNull();
        expect(ids[1]).toBe(ids[0]);

        const request = {
          organizationId: membership.id,
          userId,
          clientId,
          resourceId: rid("alpha"),
          connection: Resource.defaultConnection,
          reason: "to echo",
          place: {},
          contextId,
        };
        const requested = yield* Effect.all([approvals.requestAccess(request), approvals.requestAccess(request)], {
          concurrency: 2,
        });
        expect(requested[1]).toBe(requested[0]);
        const pending = (yield* approvals.list(member)).filter((approval) => approval.status === "pending");
        expect(pending).toHaveLength(2);

        const approvalId = requested[0];
        const decisions = yield* Effect.all(
          [
            Effect.result(approvals.decide(member, approvalId, { approve: true, grant: "session" })),
            Effect.result(approvals.decide(member, approvalId, { approve: true, grant: "session" })),
          ],
          { concurrency: 2 },
        );
        expect(decisions.filter(Result.isSuccess)).toHaveLength(1);

        const granted = { resources: [], tools: [{ resourceId: rid("alpha"), tool: "echo" }] };
        yield* contexts.grant(key, granted);
        yield* contexts.grant(key, granted);
        expect((yield* contexts.get(key)).grants.tools).toEqual([{ resourceId: "alpha", tool: "echo" }]);
      }).pipe(Effect.scoped),
    );

    it.effect("writes an expiring rule in the current place for some hours, and a lasting one for always", () =>
      Effect.gen(function* () {
        const grants = yield* AccessGrants.AccessGrants;
        const { userId, membership, member, secret } = yield* setup("hours");
        yield* offerServer(membership, userId, "alpha");
        const client = yield* TestServer.connect(secret);
        yield* client.callTool("hub_set_context", { path: "/work/api" });

        const request = yield* requestThroughWeb(client, member, "alpha");
        expect(request.place).toEqual({ path: ["/work/api"] });
        yield* grants.decide(member, request.id, { approve: true, grant: "hours", hours: 2 });
        const [rule] = yield* ownRules(member);
        expect(rule).toMatchObject({
          on: [Bundle.Item.cases.Resource.make({ resourceId: rid("alpha") })],
          when: { path: ["/work/api"] },
        });
        expect(rule?.expiresAt).toEqual(DateTime.add(yield* DateTime.now, { hours: 2 }));
        // another session in the same place gets it through the rule
        const other = yield* TestServer.connect(secret, { launch: "other" });
        yield* other.callTool("hub_set_context", { path: "/work/api" });
        expect(yield* toolNames(other)).toContain("alpha__echo");

        yield* TestClock.adjust("3 hours");
        expect((yield* toolNames(other)).filter((name) => name.startsWith("alpha__"))).toEqual([]);
        expect((yield* toolNames(client)).filter((name) => name.startsWith("alpha__"))).toEqual([]);
        expect(yield* ownRules(member)).toEqual([]);
        const cleanup = yield* makeCleanup(Cleanup.defaults);
        expect(yield* cleanup.runOnce).toMatchObject({ expiredRules: 1 });

        const again = yield* requestThroughWeb(client, member, "alpha");
        yield* grants.decide(member, again.id, { approve: true, grant: "always" });
        expect(yield* ownRules(member)).toMatchObject([
          {
            on: [Bundle.Item.cases.Resource.make({ resourceId: rid("alpha") })],
            expiresAt: null,
            when: { path: ["/work/api"] },
          },
        ]);
        yield* TestClock.adjust("30 days");
        expect(yield* toolNames(other)).toContain("alpha__echo");
      }).pipe(Effect.scoped),
    );

    it.effect("asks inline when the harness answers form elicitations", () =>
      Effect.gen(function* () {
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, member, secret } = yield* setup("inline");
        yield* offerServer(membership, userId, "alpha");
        const asked = yield* Ref.make<ReadonlyArray<string>>([]);
        const answering = (answer: McpClient.ElicitationAnswer, launch: string) =>
          TestServer.connect(secret, {
            launch,
            elicitation: (request) =>
              Effect.as(
                Ref.update(asked, (all) => [...all, request.message]),
                answer,
              ),
          });

        const denying = yield* answering({ action: "accept", content: { grant: "deny" } }, "deny");
        const denied = yield* denying
          .callTool("hub_request_access", { resource: "alpha", reason: "to echo" })
          .pipe(Effect.flip);
        expect(denied.message).toContain("denied");
        const [message] = yield* Ref.get(asked);
        expect(message).toContain("Your agent on inline-laptop asks for MCP server Server alpha");
        expect(message).toContain("to echo");

        const odd = yield* answering({ action: "accept", content: { grant: "session", extra: true } }, "odd");
        const refused = yield* odd.callTool("hub_request_access", { resource: "alpha", reason: "x" }).pipe(Effect.flip);
        expect(refused.message).toContain("does not fit the form");

        const allowing = yield* answering({ action: "accept", content: { grant: "hours", hours: 3 } }, "allow");
        const answer = textOf(yield* allowing.callTool("hub_request_access", { resource: "alpha", reason: "x" }));
        expect(answer).toContain("allowed Server alpha for 3 hours on inline-laptop");
        expect(answer).toContain("hub_call_tool with server alpha");
        expect(yield* toolNames(allowing)).toContain("alpha__echo");
        expect(yield* ownRules(member)).toMatchObject([{ when: { tags: ["client:inline-laptop"] } }]);
        // inline answers leave nothing on the Approvals page
        expect(yield* approvals.list(member)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("tightens tools by rule, never past a block, and allows an ask tool once or for the session", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const grants = yield* AccessGrants.AccessGrants;
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, member, secret } = yield* setup("tight");
        yield* offerServer(membership, userId, "alpha", {
          action: "add",
          policy: { default: "allow", tools: { danger: "block" } },
        });
        // the user's own rule can only tighten: allowing danger here does nothing, asking for echo does
        yield* configuration.createRule(membership, userId, {
          owner: Rule.Owner.cases.User.make({}),
          on: [Bundle.Item.cases.Resource.make({ resourceId: rid("alpha") })],
          mode: "default",
          tighten: { [rid("alpha")]: { default: "allow", tools: { danger: "allow", echo: "ask" } } },
        });
        const [rule] = yield* ownRules(member);
        expect(rule?.tighten).toEqual({ alpha: { default: "allow", tools: { echo: "ask" } } });
        // a removal tightens nothing, and a tightening names a server among the rule's targets
        const misplaced = yield* configuration
          .createRule(membership, userId, {
            owner: Rule.Owner.cases.User.make({}),
            off: [Bundle.Item.cases.Resource.make({ resourceId: rid("alpha") })],
            mode: "default",
            tighten: { [rid("alpha")]: { default: "ask", tools: {} } },
          })
          .pipe(Effect.flip);
        expect(misplaced._tag).toBe("InvalidRequest");

        const client = yield* TestServer.connect(secret);
        const names = yield* toolNames(client);
        expect(names).toContain("alpha__echo");
        expect(names).not.toContain("alpha__danger");

        const first = yield* client.callTool("alpha__echo", { text: "a" });
        expect(first.structuredContent).toMatchObject({
          status: "pending_approval",
          server: "alpha",
          tool: "echo",
        });
        expect(textOf(first)).toContain("awaits human approval");
        const [approval] = yield* approvals.list(member);
        const call = approval ?? (yield* Effect.die("no approval"));
        // an ask call is allowed once or for the session: never through a rule
        const longer = yield* grants.decide(member, call.id, { approve: true, grant: "always" }).pipe(Effect.flip);
        expect(longer._tag).toBe("InvalidRequest");
        expect(yield* grants.decide(member, call.id, { approve: true, grant: "session" })).toMatchObject({
          kind: "call",
          grant: "session",
        });
        // for the session, other arguments go through too
        expect(textOf(yield* client.callTool("alpha__echo", { text: "b" }))).toBe("alpha: b");
        const other = yield* TestServer.connect(secret, { launch: "other" });
        expect((yield* other.callTool("alpha__echo", { text: "b" })).structuredContent).toMatchObject({
          status: "pending_approval",
          server: "alpha",
          tool: "echo",
        });

        // inline, "session" remembers the tool for the session that answered
        const answers = yield* Ref.make(0);
        const inline = yield* TestServer.connect(secret, {
          launch: "inline",
          elicitation: () =>
            Effect.as(
              Ref.update(answers, (count) => count + 1),
              {
                action: "accept" as const,
                content: { approve: true, remember: "session" },
              },
            ),
        });
        expect(textOf(yield* inline.callTool("alpha__echo", { text: "c" }))).toBe("alpha: c");
        expect(textOf(yield* inline.callTool("alpha__echo", { text: "d" }))).toBe("alpha: d");
        expect(yield* Ref.get(answers)).toBe(1);
      }).pipe(Effect.scoped),
    );
  });
});

describe("grant kinds", () => {
  it("allow an ask call once or for the session, and access for the session, some hours or always", () => {
    expect(Approval.callGrants).toEqual(["once", "session"]);
    expect(Approval.accessGrants).toEqual(["session", "hours", "always"]);
  });
});
