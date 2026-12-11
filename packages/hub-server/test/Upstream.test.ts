import * as Bundle from "@agx-hub/domain/Bundle";
import * as Credential from "@agx-hub/domain/Credential";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpClient from "@agx-hub/mcp/McpClient";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as AccessGrants from "../src/AccessGrants.ts";
import * as Clients from "../src/Clients.ts";
import * as Configuration from "../src/Configuration.ts";
import * as Encryption from "../src/Encryption.ts";
import * as Organizations from "../src/Organizations.ts";
import * as Approvals from "../src/Approvals.ts";
import * as AuditLog from "../src/AuditLog.ts";
import * as UpstreamCredentials from "../src/UpstreamCredentials.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as UpstreamServing from "../src/UpstreamServing.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestServer from "./TestServer.ts";

/** A harness connecting to agx hub's `/mcp` with an API token. */
// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? String(block["text"]) : "")).join("\n");

const ServersOf = Schema.Struct({ servers: Schema.Array(UpstreamServing.ServerReport) });
const serversOf = (result: { readonly structuredContent?: unknown }) =>
  Schema.decodeUnknownEffect(ServersOf)(result.structuredContent).pipe(Effect.map((decoded) => decoded.servers));

const oauth = (redirect: Resource.OAuthRedirect, loopbackPort = 3000) => [
  Resource.McpAuthMethod.cases.OAuth.make({
    key: "oauth",
    label: "OAuth",
    settings: { clientId: null, scopes: "", redirect, loopbackPort },
  }),
];

/** An owner of a new organization with an API token on a new client. */
const setup = (prefix: string, toolLoading: Client.ToolLoading = "native") =>
  TestServer.harness(`${prefix}-owner`, {
    organization: { id: `org-${prefix}`, name: prefix, role: "owner" },
    client: `${prefix}-laptop`,
    toolLoading,
  });

/** Creates an MCP server resource and hands it to the whole organization. */
const addServer = Effect.fn("addServer")(function* (
  membership: Session.Membership,
  userId: Session.UserId,
  id: string,
  spec: { readonly path: string } & Partial<{
    readonly auth: Resource.McpAuth;
    readonly policy: Resource.McpServerPolicy;
  }>,
) {
  const configuration = yield* Configuration.Configuration;
  const url = yield* FakeUpstreams.Origin;
  yield* TestServer.createResource(
    membership.id,
    {
      id: rid(id),
      name: `Server ${id}`,
      description: "",
      spec: Resource.ResourceSpec.cases.McpServer.make({
        url: `${url}${spec.path}`,
        auth: spec.auth ?? [Resource.McpAuthMethod.cases.None.make({})],
        policy: spec.policy ?? Resource.defaultPolicy,
      }),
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

/** Follows agx hub's authorization URL to the fake provider, which redirects straight back; answers that location. */
const signIn = (authorizationUrl: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(authorizationUrl);
    expect(response.status).toBe(302);
    return Headers.get(response.headers, "location").pipe(Option.getOrThrow);
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

describe("namespacedName", () => {
  it("prefixes the server ID and keeps names MCP allows", () => {
    expect(UpstreamServing.namespacedName("github", "create_issue")).toBe("github__create_issue");
    const odd = UpstreamServing.namespacedName("github", "odd name!");
    expect(odd).toMatch(/^github__odd_name__[a-z0-9]+$/);
    expect(odd).not.toBe(UpstreamServing.namespacedName("github", "odd_name_"));
    const long = UpstreamServing.namespacedName("a-long-server-id", "x".repeat(200));
    expect(long.length).toBeLessThanOrEqual(UpstreamServing.maxToolName);
    expect(long).toMatch(/^[A-Za-z0-9_.-]+$/);
  });
});

const hash = (server: string, tool: string, args: McpSchema.ToolArguments) =>
  Approvals.argumentsHash(rid(server), tool, args);

describe("approval arguments", () => {
  it.effect("canonicalizes JSON with keys sorted at every depth and no whitespace", () =>
    Effect.gen(function* () {
      expect(yield* Approvals.canonicalJson({ b: [3, { y: null, x: "é\n" }], a: true, "10": 1, "2": 2 })).toBe(
        String.raw`{"10":1,"2":2,"a":true,"b":[3,{"x":"é\n","y":null}]}`,
      );
    }),
  );

  it.effect("hashes the server, tool and arguments, whatever the key order", () =>
    Effect.gen(function* () {
      const base = yield* hash("gh", "create", { title: "a", labels: ["x"], meta: { p: 1, q: 2 } });
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      expect(yield* hash("gh", "create", { meta: { q: 2, p: 1 }, labels: ["x"], title: "a" })).toBe(base);
      expect(yield* hash("gh", "create", { title: "b", labels: ["x"], meta: { p: 1, q: 2 } })).not.toBe(base);
      expect(yield* hash("gh", "create", { title: "a", labels: ["x"], meta: { p: 1, q: 2 }, extra: null })).not.toBe(
        base,
      );
      expect(yield* hash("gl", "create", { title: "a", labels: ["x"], meta: { p: 1, q: 2 } })).not.toBe(base);
      expect(yield* hash("gh", "delete", { title: "a", labels: ["x"], meta: { p: 1, q: 2 } })).not.toBe(base);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it("hides secret-looking keys", () => {
    for (const key of ["password", "clientSecret", "x-api-key", "accessToken", "AUTHORIZATION", "private_key"]) {
      expect(Approvals.isSecretKey(key)).toBe(true);
    }
    for (const key of ["max_tokens", "title", "secretName", "tokenCount"]) {
      expect(Approvals.isSecretKey(key)).toBe(false);
    }
  });
});

const bearer = (token: string) => Credential.PersonalSecretInput.cases.Bearer.make({ token });

describe("upstream servers through /mcp", () => {
  it.layer(TestServer.layer.pipe(Layer.provideMerge(FakeUpstreams.layer)))((it) => {
    it.effect("lists a native credential's tools namespaced, reports a failing server, and switches to search", () =>
      Effect.gen(function* () {
        const { userId, membership, secret, clientId } = yield* setup("nat");
        yield* addServer(membership, userId, "alpha", {
          path: "/up/alpha/mcp",
          policy: { default: "allow", tools: { danger: "block" } },
        });
        yield* addServer(membership, userId, "beta", { path: "/up/beta/mcp" });
        yield* addServer(membership, userId, "broken", { path: "/up/broken/mcp" });

        const client = yield* TestServer.connect(secret);
        const names = (yield* client.listTools).map((tool) => tool.name);
        expect(names).toEqual([
          "hub_whoami",
          "hub_get_context",
          "hub_set_context",
          "hub_call_start",
          "hub_call_status",
          "hub_call_wait",
          "hub_call_list",
          "hub_call_watch",
          "alpha__echo",
          UpstreamServing.namespacedName("alpha", "odd name!"),
          "beta__search_issues",
          "beta__create_issue",
        ]);
        expect(textOf(yield* client.callTool("beta__create_issue", { title: "bug" }))).toBe("created bug");
        const servers = yield* serversOf(yield* client.callTool("hub_get_context"));
        expect(servers).toMatchObject([
          { id: "alpha", status: "ok", tools: 2 },
          { id: "beta", status: "ok", tools: 2 },
          { id: "broken", status: "error", tools: 0 },
        ]);

        // the client's tool loading, not the server, decides: the same servers through search
        expect((yield* (yield* Clients.Clients).update(userId, clientId, { toolLoading: "search" })).toolLoading).toBe(
          "search",
        );
        expect((yield* client.listTools).map((tool) => tool.name)).toEqual([
          "hub_whoami",
          "hub_get_context",
          "hub_set_context",
          "hub_call_start",
          "hub_call_status",
          "hub_call_wait",
          "hub_call_list",
          "hub_call_watch",
          "hub_search_tools",
          "hub_call_tool",
        ]);
        expect(yield* client.callTool("hub_get_context")).toMatchObject({
          structuredContent: { tool_loading: "search" },
        });
      }).pipe(Effect.scoped),
    );

    it.effect("finds a search credential's tools with hub_search_tools and calls them with hub_call_tool", () =>
      Effect.gen(function* () {
        const auditLog = yield* AuditLog.AuditLog;
        const { userId, membership, member, secret } = yield* setup("agg", "search");
        yield* addServer(membership, userId, "alpha", {
          path: "/up/alpha/mcp",
          policy: { default: "allow", tools: { danger: "block" } },
        });
        yield* addServer(membership, userId, "beta", { path: "/up/beta/mcp" });
        yield* addServer(membership, userId, "broken", { path: "/up/broken/mcp" });

        const client = yield* TestServer.connect(secret);
        const names = (yield* client.listTools).map((tool) => tool.name);
        expect(names).toEqual([
          "hub_whoami",
          "hub_get_context",
          "hub_set_context",
          "hub_call_start",
          "hub_call_status",
          "hub_call_wait",
          "hub_call_list",
          "hub_call_watch",
          "hub_search_tools",
          "hub_call_tool",
        ]);

        expect(
          textOf(yield* client.callTool("hub_call_tool", { server: "alpha", tool: "echo", arguments: { text: "hi" } })),
        ).toBe("alpha: hi");

        const found = yield* client.callTool("hub_search_tools", { query: "file new issue", server: "beta" });
        expect(found.structuredContent).toMatchObject({
          tools: [
            { server: "beta", name: "create_issue", input_schema: { properties: { title: { type: "string" } } } },
            { server: "beta", name: "search_issues" },
          ],
          errors: [],
        });
        const created = yield* client.callTool("hub_call_tool", {
          server: "beta",
          tool: "create_issue",
          arguments: { title: "bug" },
        });
        expect(textOf(created)).toBe("created bug");
        const refused = yield* client
          .callTool("hub_call_tool", { server: "beta", tool: "create_issue", arguments: { title: "fail" } })
          .pipe(Effect.flip);
        expect(refused.message).toBe("the tracker refused");
        const blocked = yield* client
          .callTool("hub_call_tool", { server: "alpha", tool: "danger", arguments: {} })
          .pipe(Effect.flip);
        expect(blocked.message).toContain("blocked");

        // An upstream listen stream opens with every list changed (see `McpServer`), which drops agx hub's cached
        // lists of that server once after connecting; a fresh search lists them again, so hub_get_context counts tools.
        const everything = yield* client.callTool("hub_search_tools", { query: "" });
        expect(everything.structuredContent).toMatchObject({ errors: [{ server: "broken" }] });
        const servers = yield* serversOf(yield* client.callTool("hub_get_context"));
        expect(servers).toMatchObject([
          { id: "alpha", status: "ok", tools: 2 },
          { id: "beta", status: "ok", tools: 2 },
          { id: "broken", tools: 0 },
        ]);

        const audit = yield* auditLog.list(member, 50);
        expect(audit.map((entry) => [entry.resourceId, entry.tool, entry.outcome])).toEqual([
          ["alpha", "danger", "blocked"],
          ["beta", "create_issue", "error"],
          ["beta", "create_issue", "ok"],
          ["alpha", "echo", "ok"],
        ]);
        expect(audit[0]).toMatchObject({ user: { id: userId }, client: { name: "agg-laptop" } });
      }).pipe(Effect.scoped),
    );

    it.effect("serves the upstream servers of the token's client's organization, not the first one joined", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organizations = yield* Organizations.Organizations;
        const auditLog = yield* AuditLog.AuditLog;
        const first = yield* setup("two-first");
        yield* addServer(first.membership, first.userId, "beta", { path: "/up/beta/mcp" });
        // The same user joins a second organization later and gets a token there.
        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('org-two-second', 'Second', 'second', now())`;
        yield* sql`
          INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES ('two-second-member', 'org-two-second', ${first.userId}, 'owner', now() + interval '1 hour')
        `;
        // SAFETY: the organization inserted above.
        const second = yield* organizations
          .membershipIn(first.userId, "org-two-second" as Session.OrganizationId)
          .pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        yield* addServer(second, first.userId, "alpha", { path: "/up/alpha/mcp" });
        const created = yield* TestServer.createToken(
          first.userId,
          { name: "agent", client: Client.ClientChoice.cases.New.make({ name: "second-laptop" }) },
          second.id,
        );

        const client = yield* TestServer.connect(created.secret);
        const names = (yield* client.listTools).map((tool) => tool.name);
        expect(names).toContain("alpha__echo");
        expect(names.filter((name) => name.startsWith("beta__"))).toEqual([]);
        expect(textOf(yield* client.callTool("alpha__echo", { text: "hi" }))).toBe("alpha: hi");
        const audit = yield* auditLog.list({ userId: first.userId, membership: second }, 50);
        expect(audit.map((entry) => [entry.resourceId, entry.tool])).toEqual([["alpha", "echo"]]);
        expect(yield* auditLog.list(first.member, 50)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("detaches ask calls for web-app approval, executes once when approved, and expires undecided ones", () =>
      Effect.gen(function* () {
        const approvals = yield* Approvals.Approvals;
        const grants = yield* AccessGrants.AccessGrants;
        const sql = yield* SqlClient.SqlClient;
        const { userId, membership, member, secret } = yield* setup("ask");
        yield* addServer(membership, userId, "gated", {
          path: "/up/alpha/mcp",
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);

        const first = yield* client.callTool("gated__echo", { text: "a" });
        expect(textOf(first)).toContain("http://localhost:4380/approvals?id=apv_");
        expect(first.structuredContent).toMatchObject({
          status: "pending_approval",
          server: "gated",
          tool: "echo",
        });
        // SAFETY: detached tool result carries `call_id` in structuredContent.
        const firstCallId = (first.structuredContent as { call_id: string }).call_id;
        const [pending] = yield* approvals.list(member);
        expect(pending).toMatchObject({
          resourceId: "gated",
          tool: "echo",
          status: "pending",
          arguments: { text: '{\n  "text": "a"\n}', truncated: false },
        });
        // asking again with the same arguments deduplicates to the same pending approval and call_id
        const dup = yield* client.callTool("gated__echo", { text: "a" });
        expect(dup.structuredContent).toMatchObject({ status: "pending_approval", call_id: firstCallId });
        expect(yield* approvals.list(member)).toHaveLength(1);

        const approval = pending ?? (yield* Effect.die("no approval"));
        // the approval stores the call's hash, and its arguments only sealed
        const [row] = yield* sql<{ arguments_hash: string; sealed_arguments: Uint8Array }>`
          SELECT arguments_hash, sealed_arguments FROM approvals WHERE id = ${approval.id}
        `;
        expect(row?.arguments_hash).toBe(yield* Approvals.argumentsHash(rid("gated"), "echo", { text: "a" }));
        expect(new TextDecoder().decode(row?.sealed_arguments)).not.toContain('"text"');

        yield* TestClock.adjust("1 minute");
        yield* grants.decide(member, approval.id, { approve: true, grant: "once" });
        // approving executes the pending background call and stores its result
        const waited = yield* client.callTool("hub_call_wait", { call_ids: [firstCallId], timeout_seconds: 10 });
        expect(waited.structuredContent).toMatchObject({
          timed_out: false,
          calls: [
            {
              call_id: firstCallId,
              status: "completed",
              result: { content: [{ type: "text", text: "alpha: a" }] },
            },
          ],
        });

        // other arguments ask anew
        const other = yield* client.callTool("gated__echo", { text: "rm -rf /" });
        expect(other.structuredContent).toMatchObject({ status: "pending_approval", server: "gated", tool: "echo" });
        expect((yield* approvals.list(member)).map((entry) => [entry.arguments?.text, entry.status])).toEqual([
          ['{\n  "text": "rm -rf /"\n}', "pending"],
          ['{\n  "text": "a"\n}', "used"],
        ]);
        // the approval was used up: calling again with the same arguments asks anew
        const again = yield* client.callTool("gated__echo", { text: "a" });
        expect(again.structuredContent).toMatchObject({ status: "pending_approval" });
        const after = yield* approvals.list(member);
        expect(after.map((entry) => entry.status)).toEqual(["pending", "pending", "used"]);
        expect((yield* approvals.decide(member, approval.id, { approve: true }).pipe(Effect.flip))._tag).toBe(
          "InvalidRequest",
        );

        // an undecided approval and its pending call expire
        yield* TestClock.adjust("16 minutes");
        expect((yield* approvals.list(member))[0]?.status).toBe("expired");
        // SAFETY: detached tool result carries `call_id` in structuredContent.
        const againCallId = (again.structuredContent as { call_id: string }).call_id;
        expect((yield* client.callTool("hub_call_status", { call_id: againCallId })).structuredContent).toMatchObject({
          call_id: againCallId,
          status: "expired",
        });
      }).pipe(Effect.provide(Digest.layerWebCrypto), Effect.scoped),
    );

    it.effect("shows an approval's arguments with secrets hidden, truncated when big", () =>
      Effect.gen(function* () {
        const approvals = yield* Approvals.Approvals;
        const { userId, membership, member, secret } = yield* setup("big", "search");
        yield* addServer(membership, userId, "gated", {
          path: "/up/beta/mcp",
          policy: { default: "ask", tools: {} },
        });
        const client = yield* TestServer.connect(secret);
        const title = "x".repeat(10_000);
        const firstBig = yield* client.callTool("hub_call_tool", {
          server: "gated",
          tool: "create_issue",
          arguments: { title, apiKey: "sk-live-1" },
        });
        expect(firstBig.structuredContent).toMatchObject({ status: "pending_approval" });
        const [big] = yield* approvals.list(member);
        expect(big?.arguments?.truncated).toBe(true);
        expect(big?.arguments?.text.length).toBeLessThanOrEqual(Approvals.previewChars + 2);
        expect(big?.arguments?.text.startsWith('{\n  "title": "xxx')).toBe(true);
        // newest first: the next one is asked for later
        yield* TestClock.adjust("1 second");

        const firstSmall = yield* client.callTool("hub_call_tool", {
          server: "gated",
          tool: "create_issue",
          arguments: { title: "small", auth: { accessToken: "at-secret", user: "me" }, max_tokens: 5 },
        });
        expect(firstSmall.structuredContent).toMatchObject({ status: "pending_approval" });
        const [small] = yield* approvals.list(member);
        expect(small?.arguments).toEqual({
          text: '{\n  "title": "small",\n  "auth": {\n    "accessToken": "[redacted]",\n    "user": "me"\n  },\n  "max_tokens": 5\n}',
          truncated: false,
        });
        yield* TestClock.adjust("1 second");
        // a call without arguments shows them empty
        const emptyArgs = yield* client.callTool("hub_call_tool", { server: "gated", tool: "search_issues" });
        expect(emptyArgs.structuredContent).toMatchObject({ status: "pending_approval" });
        expect((yield* approvals.list(member))[0]?.arguments).toEqual({ text: "{}", truncated: false });
      }).pipe(Effect.scoped),
    );

    it.effect("asks through an elicitation when the harness can answer one", () =>
      Effect.gen(function* () {
        const approvals = yield* Approvals.Approvals;
        const auditLog = yield* AuditLog.AuditLog;
        const { userId, membership, member, secret } = yield* setup("elicit");
        yield* addServer(membership, userId, "gated", {
          path: "/up/alpha/mcp",
          policy: { default: "allow", tools: { echo: "ask" } },
        });
        const asked = yield* Ref.make<ReadonlyArray<string>>([]);
        const accepting = yield* TestServer.connect(secret, {
          elicitation: (request) =>
            Effect.as(
              Ref.update(asked, (messages) => [...messages, request.message]),
              {
                action: "accept" as const,
                content: { approve: true },
              },
            ),
        });
        expect(textOf(yield* accepting.callTool("gated__echo", { text: "b" }))).toBe("alpha: b");
        expect(yield* Ref.get(asked)).toEqual([
          'Allow Server gated to run echo on elicit-laptop with these arguments?\n\n{\n  "text": "b"\n}',
        ]);

        // big arguments are cut in the message, and say so
        yield* Ref.set(asked, []);
        expect(textOf(yield* accepting.callTool("gated__echo", { text: "y".repeat(5000) }))).toHaveLength(5007);
        const [bigMessage = ""] = yield* Ref.get(asked);
        expect(bigMessage.length).toBeLessThan(Approvals.messagePreviewChars + 200);
        expect(bigMessage).toContain('"text": "yyy');
        expect(bigMessage.endsWith("(The arguments are longer than shown.)")).toBe(true);

        const declining = yield* TestServer.connect(secret, {
          elicitation: () => Effect.succeed({ action: "decline" as const }),
        });
        const declined = yield* declining.callTool("gated__echo", { text: "b" }).pipe(Effect.flip);
        expect(declined.message).toContain("declined");
        expect((yield* auditLog.list(member, 10)).map((entry) => entry.outcome)).toEqual(["denied", "ok", "ok"]);
        expect(yield* approvals.list(member)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses elicitation answers that do not fit the form it asked for", () =>
      Effect.gen(function* () {
        const auditLog = yield* AuditLog.AuditLog;
        const { userId, membership, member, secret } = yield* setup("invalid");
        yield* addServer(membership, userId, "gated", {
          path: "/up/alpha/mcp",
          policy: { default: "ask", tools: {} },
        });
        const answering = (answer: McpClient.ElicitationAnswer) =>
          TestServer.connect(secret, { elicitation: () => Effect.succeed(answer) });
        const answers: ReadonlyArray<McpClient.ElicitationAnswer> = [
          { action: "accept" },
          { action: "accept", content: {} },
          { action: "accept", content: { approve: "true" } },
          { action: "accept", content: { approve: 1 } },
          { action: "accept", content: { approve: true, also: "delete_everything" } },
        ];
        for (const answer of answers) {
          const client = yield* answering(answer);
          const refused = yield* client.callTool("gated__echo", { text: "c" }).pipe(Effect.flip);
          expect(refused.message).toContain("does not fit the form");
        }
        const no = yield* (yield* answering({ action: "accept", content: { approve: false } }))
          .callTool("gated__echo", { text: "c" })
          .pipe(Effect.flip);
        expect(no.message).toContain("declined");
        // a cancelled elicitation is no answer: the client may not have shown it, so the web app asks instead
        const cancelled = yield* (yield* answering({ action: "cancel" })).callTool("gated__echo", { text: "c" });
        expect(textOf(cancelled)).toContain("http://localhost:4380/approvals?id=apv_");
        expect(cancelled.structuredContent).toMatchObject({
          status: "pending_approval",
          server: "gated",
          tool: "echo",
        });
        // none ran upstream
        expect((yield* auditLog.list(member, 10)).map((entry) => entry.outcome)).toEqual([
          "approval_required",
          ...Array.from({ length: answers.length + 1 }, () => "denied"),
        ]);
        // a call without arguments says so
        const asked = yield* Ref.make<ReadonlyArray<string>>([]);
        const accepting = yield* TestServer.connect(secret, {
          elicitation: (request) =>
            Effect.as(
              Ref.update(asked, (messages) => [...messages, request.message]),
              {
                action: "accept" as const,
                content: { approve: true },
              },
            ),
        });
        expect(textOf(yield* accepting.callTool("gated__danger"))).toBe("deleted everything");
        expect(yield* Ref.get(asked)).toEqual([
          "Allow Server gated to run danger on invalid-laptop with no arguments?",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("serves a server once per connection a rule turns it on with, each under its own name", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const configuration = yield* Configuration.Configuration;
        const { userId, membership, member, secret } = yield* setup("conns");
        yield* addServer(membership, userId, "tracker", {
          path: "/up/tokened/mcp",
          auth: [Resource.McpAuthMethod.cases.Bearer.make({})],
        });
        yield* credentials.connect(member, rid("tracker"), "default", bearer("tok-personal"));
        yield* credentials.connect(member, rid("tracker"), "client-x", bearer("tok-client-x"));

        // The organization's rule names no connection: the default one is used.
        const before = yield* TestServer.connect(secret);
        expect((yield* before.listTools).map((tool) => tool.name)).toContain("tracker__whoami");
        expect((yield* before.listTools).map((tool) => tool.name)).not.toContain("tracker-client-x__whoami");
        expect(textOf(yield* before.callTool("tracker__whoami"))).toBe("tok-personal");

        const rule = yield* configuration.createRule(membership, userId, {
          name: "Use client-x connection",
          owner: Rule.Owner.cases.User.make({}),
          on: [Bundle.Item.cases.Resource.make({ resourceId: rid("tracker"), connection: "client-x" })],
          mode: "default",
        });
        expect(rule.on).toEqual([
          Bundle.Item.cases.Resource.make({ resourceId: rid("tracker"), connection: "client-x" }),
        ]);

        const client = yield* TestServer.connect(secret);
        const names = (yield* client.listTools).map((tool) => tool.name);
        expect(names).toContain("tracker__whoami");
        expect(names).toContain("tracker-client-x__whoami");
        expect(textOf(yield* client.callTool("tracker__whoami"))).toBe("tok-personal");
        expect(textOf(yield* client.callTool("tracker-client-x__whoami"))).toBe("tok-client-x");

        // A named connection the user does not have is theirs to sign in; nothing stands in for it.
        yield* credentials.disconnect(member, rid("tracker"), "client-x");
        const after = yield* TestServer.connect(secret);
        expect((yield* after.listTools).map((tool) => tool.name)).not.toContain("tracker-client-x__whoami");
        expect(yield* serversOf(yield* after.callTool("hub_get_context"))).toMatchObject([
          { id: "tracker", connection: "default", status: "ok" },
          {
            id: "tracker-client-x",
            resource_id: "tracker",
            connection: "client-x",
            status: "needs_connection",
            connect_url: "http://localhost:4380/connections?connect=tracker&connection=client-x",
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("signs in with discovery, dynamic registration and PKCE, then refreshes expired and refused tokens", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const fakeAs = yield* FakeUpstreams.FakeAs;
        const { userId, membership, member, secret } = yield* setup("oauth");
        const other = yield* TestServer.seedUser("oauth-other", {
          organization: { id: "org-oauth", name: "oauth", role: "member" },
        });
        yield* addServer(membership, userId, "secure", { path: "/up/secure/mcp", auth: oauth("hub") });
        const url = yield* FakeUpstreams.Origin;

        const before = yield* TestServer.connect(secret);
        expect((yield* before.listTools).map((tool) => tool.name)).not.toContain("secure__whoami");
        expect(yield* serversOf(yield* before.callTool("hub_get_context"))).toEqual([
          {
            id: "secure",
            resource_id: "secure",
            connection: "default",
            name: "Server secure",
            status: "needs_connection",
            tools: 0,
            message: "Sign in to Server secure in agx hub to use it",
            connect_url: "http://localhost:4380/connections?connect=secure",
          },
        ]);

        const authorization = yield* credentials.authorizeConnection(member, rid("secure"), "default", {});
        expect(authorization).toMatchObject({
          redirect: "hub",
          redirectUri: "http://localhost:4380/oauth/upstream/callback",
        });
        const params = new URL(authorization.authorizationUrl).searchParams;
        expect(authorization.authorizationUrl.startsWith(`${url}/as/authorize?`)).toBe(true);
        expect(params.get("code_challenge_method")).toBe("S256");
        expect(params.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(params.get("client_id")).toMatch(/^client-\d+$/);
        expect(params.get("scope")).toBe("mcp:read");
        expect(params.get("resource")).toBe(`${url}/up/secure/mcp`);

        const redirected = yield* signIn(authorization.authorizationUrl);
        expect(redirected.startsWith("http://localhost:4380/oauth/upstream/callback?code=")).toBe(true);
        // someone else cannot complete it
        const stolen = yield* credentials.complete(other, redirected).pipe(Effect.flip);
        expect(stolen._tag).toBe("OAuthFailed");
        const connected = yield* credentials.complete(userId, redirected);
        expect(connected.credential.oauth).toMatchObject({ connected: true, scope: "mcp:read", lastError: null });
        expect((yield* Ref.get(fakeAs)).lastResource).toBe(`${url}/up/secure/mcp`);
        // each sign-in completes once
        expect((yield* credentials.complete(userId, redirected).pipe(Effect.flip))._tag).toBe("OAuthFailed");

        const client = yield* TestServer.connect(secret);
        expect((yield* client.listTools).map((tool) => tool.name)).toContain("secure__whoami");
        expect(textOf(yield* client.callTool("secure__whoami"))).toBe("at-1");

        // the token expires: one refresh, however many calls need it at once
        yield* TestClock.adjust("2 hours");
        const answers = yield* Effect.forEach([1, 2, 3], () => client.callTool("secure__whoami"), {
          concurrency: "unbounded",
        });
        expect(answers.map(textOf)).toEqual(["at-2", "at-2", "at-2"]);
        expect((yield* Ref.get(fakeAs)).refreshes).toBe(1);

        // the server refuses the token before it expires: refreshed on the 401, and the call retried
        yield* Ref.update(fakeAs, (state) => ({ ...state, accessTokens: new Set<string>() }));
        expect(textOf(yield* client.callTool("secure__whoami"))).toBe("at-3");
        expect((yield* Ref.get(fakeAs)).refreshes).toBe(2);

        // the grant is revoked altogether: the connection asks to sign in again
        yield* Ref.update(fakeAs, (state) => ({
          ...state,
          accessTokens: new Set<string>(),
          refreshTokens: new Set<string>(),
        }));
        yield* client.callTool("secure__whoami").pipe(Effect.flip);
        const [status] = yield* credentials.connections(member);
        expect(status).toMatchObject({ resourceId: "secure", connections: [{ status: "error" }] });
        expect(status?.connections[0]?.credential.oauth?.lastError).toContain("invalid_grant");
        expect((yield* serversOf(yield* client.callTool("hub_get_context")))[0]?.status).toBe("needs_connection");
      }).pipe(Effect.scoped),
    );

    it.effect("completes a loopback sign-in from the pasted URL, checking its state and its age", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const { userId, membership, member } = yield* setup("loop");
        yield* addServer(membership, userId, "loop", {
          path: "/up/secure/mcp",
          auth: oauth("loopback", 33_418),
        });

        const authorization = yield* credentials.authorizeConnection(member, rid("loop"), "default", {});
        expect(authorization).toMatchObject({ redirect: "loopback", redirectUri: "http://localhost:33418/callback" });
        const pasted = yield* signIn(authorization.authorizationUrl);
        expect(pasted.startsWith("http://localhost:33418/callback?code=")).toBe(true);

        const tampered = new URL(pasted);
        tampered.searchParams.set("state", "forged");
        expect((yield* credentials.complete(userId, tampered.toString()).pipe(Effect.flip)).message).toContain(
          "unknown",
        );
        expect((yield* credentials.complete(userId, "not a url").pipe(Effect.flip))._tag).toBe("OAuthFailed");
        const done = yield* credentials.complete(userId, pasted);
        expect(done.credential.oauth?.connected).toBe(true);

        const late = yield* credentials.authorizeConnection(member, rid("loop"), "default", {});
        const latePasted = yield* signIn(late.authorizationUrl);
        yield* TestClock.adjust("11 minutes");
        expect((yield* credentials.complete(userId, latePasted).pipe(Effect.flip)).message).toContain("expired");
      }).pipe(Effect.scoped),
    );

    it.effect("answers the callback with a page that announces how the sign-in ended", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const { userId, membership, member } = yield* setup("page");
        yield* addServer(membership, userId, "paged", { path: "/up/secure/mcp", auth: oauth("hub") });
        const cookie = yield* TestServer.signIn(userId);
        const base = yield* TestServer.url;
        // The provider sends the browser to agx hub's public URL; the test server listens elsewhere.
        const callback = (redirected: string, headers: Record<string, string> = { cookie }) =>
          Effect.gen(function* () {
            const at = new URL(redirected);
            const response = yield* HttpClient.get(`${base}${at.pathname}${at.search}`, { headers });
            return {
              status: response.status,
              type: Headers.get(response.headers, "content-type").pipe(Option.getOrElse(() => "")),
              body: yield* response.text,
            };
          }).pipe(Effect.provide(FetchHttpClient.layer));

        const authorization = yield* credentials.authorizeConnection(member, rid("paged"), "default", {
          returnTo: "/connections?connect=paged",
        });
        const state = new URL(authorization.authorizationUrl).searchParams.get("state") ?? "";
        const redirected = yield* signIn(authorization.authorizationUrl);
        const page = yield* callback(redirected);
        expect(page.status).toBe(200);
        expect(page.type).toContain("text/html");
        expect(page.body).toContain("<h1>Signed in to Server paged</h1>");
        expect(page.body).toContain("You can close this window.");
        expect(page.body).toContain('href="http://localhost:4380/connections?connect=paged"');
        expect(page.body).toContain(`new BroadcastChannel("${Credential.signInChannel}")`);
        expect(page.body).toContain(`"_tag":"SignedIn","state":"${state}","credentialId":"crd_`);

        // the same address again: the sign-in finished already
        const spent = yield* callback(redirected);
        expect(spent.status).toBe(400);
        expect(spent.body).toContain("<h1>Signing in failed</h1>");
        expect(spent.body).toContain(`"_tag":"SignInFailed","state":"${state}"`);
        expect(spent.body).toContain("Close this window and try again from agx hub.");

        // a browser without the agx hub session
        const anonymous = yield* callback(redirected, {});
        expect(anonymous.status).toBe(400);
        expect(anonymous.body).toContain("Sign in to agx hub in this browser, then start the connection again");

        // what the provider says goes into the page as text, and cannot end its script
        const refused = yield* credentials.authorizeConnection(member, rid("paged"), "default", {});
        const refusedAt = new URL("http://localhost:4380/oauth/upstream/callback");
        refusedAt.searchParams.set("state", new URL(refused.authorizationUrl).searchParams.get("state") ?? "");
        refusedAt.searchParams.set("error", "access_denied");
        refusedAt.searchParams.set("error_description", "</script><b>no</b>");
        const refusedPage = yield* callback(refusedAt.href);
        expect(refusedPage.status).toBe(400);
        expect(refusedPage.body).toContain("The provider refused the sign-in: &lt;/script&gt;&lt;b&gt;no&lt;/b&gt;");
        expect(refusedPage.body).not.toContain("<b>no</b>");
        expect(refusedPage.body).toContain(String.raw`\u003c/script>\u003cb>no\u003c/b>`);
      }).pipe(Effect.scoped),
    );

    it.effect("seals what credentials hold and keeps shared ones to owners and admins", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const encryption = yield* Encryption.Encryption;
        const organizations = yield* Organizations.Organizations;
        const sql = yield* SqlClient.SqlClient;
        const { member } = yield* setup("seal");
        const created = yield* credentials.create(member, {
          name: "Service account",
          owner: Credential.SharedOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.Headers.make({ headers: { "x-api-key": "super-secret-value" } }),
        });
        expect(created).toMatchObject({
          kind: "headers",
          headerNames: ["x-api-key"],
          owner: Credential.Owner.cases.Org.make({}),
        });
        const shown = yield* Schema.encodeEffect(Schema.fromJsonString(Credential.Credential))(created);
        expect(shown).not.toContain("super-secret-value");

        const [row] = yield* sql<{
          sealed: Uint8Array;
        }>`SELECT sealed FROM upstream_credentials WHERE id = ${created.id}`;
        const sealed = row?.sealed ?? new Uint8Array();
        expect(new TextDecoder().decode(sealed)).not.toContain("super-secret-value");
        expect(yield* encryption.decryptString(sealed, `credential:${created.id}`)).toContain("super-secret-value");
        // the record ID is the associated data: the ciphertext does not open as another credential's
        expect((yield* encryption.decryptString(sealed, "credential:crd_other").pipe(Effect.flip))._tag).toBe(
          "DecryptionFailed",
        );

        const memberId = yield* TestServer.seedUser("seal-member", {
          organization: { id: "org-seal", name: "seal", role: "member" },
        });
        const plain: MemberAccess.Member = {
          userId: memberId,
          membership: yield* organizations.membership(memberId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie),
        };
        expect((yield* credentials.list(plain)).map((credential) => credential.id)).toEqual([created.id]);
        const refused = yield* credentials.update(plain, created.id, { name: "mine", secret: null }).pipe(Effect.flip);
        expect(refused._tag).toBe("Forbidden");
        expect((yield* credentials.remove(plain, created.id).pipe(Effect.flip))._tag).toBe("Forbidden");
      }),
    );
  });
});
