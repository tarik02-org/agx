import * as Bundle from "@agx-hub/domain/Bundle";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Audit from "@agx-hub/domain/Audit";
import type * as Session from "@agx-hub/domain/Session";
import { makeMcpClient } from "@agx-hub/mcp/McpClientLive";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Configuration from "../src/Configuration.ts";
import * as AuditLog from "../src/AuditLog.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

/** Creates the fake `alpha` server as an organization resource and turns it on for everyone. */
const addAlpha = Effect.fn("addAlpha")(function* (membership: Session.Membership, userId: Session.UserId) {
  const configuration = yield* Configuration.Configuration;
  const url = yield* FakeUpstreams.Origin;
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
    owner: Rule.Owner.cases.Org.make({}),
    action: "add",
    targets: [Bundle.Item.cases.Resource.make({ resourceId: rid("alpha") })],
    mode: "default",
  });
});

/** A harness connected to `/mcp` with `headers` beside its token, introducing itself as `clientInfo`. */
const connectWith = (
  secret: string,
  headers: Record<string, string>,
  clientInfo: { readonly name: string; readonly version: string },
  versionNegotiation: "auto" | "legacy" = "auto",
) =>
  Effect.flatMap(TestServer.url, (url) =>
    makeMcpClient({
      url: `${url}/mcp`,
      headers: { authorization: `Bearer ${secret}`, ...headers },
      clientInfo,
      versionNegotiation,
    }),
  ).pipe(Effect.provide(FetchHttpClient.layer));

/** The API as `userId`, signed in with a browser session, through the test server's own client. */
const clientAs = (userId: Session.UserId) =>
  Effect.flatMap(TestServer.signIn(userId), (cookie) =>
    HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    }),
  );

/** The cursor after a page; a missing entry gives one before every call, so the next page comes back empty. */
const after = (page: ReadonlyArray<Audit.Entry>) => page.at(-1)?.cursor ?? "0.0";

describe("the audit log", () => {
  it.layer(TestServer.layer.pipe(Layer.provideMerge(FakeUpstreams.layer)))((it) => {
    it.effect("records the harness, its definition, the agent's name and version and the launch a launcher names", () =>
      Effect.gen(function* () {
        const auditLog = yield* AuditLog.AuditLog;
        const { userId, membership, member, secret } = yield* TestServer.harness("agent-launched");
        yield* addAlpha(membership, userId);

        const client = yield* connectWith(
          secret,
          { "x-agx-launch": "review-1", "x-agx-harness": "codex", "x-agx-harness-definition": "codex-lb" },
          { name: "codex-mcp-client", version: "0.40.0" },
        );
        yield* client.callTool("alpha__echo", { text: "hi" });

        const [entry] = yield* auditLog.list(member, 10);
        expect(entry).toMatchObject({
          resourceId: "alpha",
          tool: "echo",
          outcome: "ok",
          agent: {
            harness: "codex",
            harnessDefinition: "codex-lb",
            name: "codex-mcp-client",
            version: "0.40.0",
            launch: "review-1",
          },
        });
      }).pipe(Effect.scoped),
    );

    it.effect.each(["auto", "legacy"] as const)(
      "falls back to the client's own name and version without launcher headers (%s handshake)",
      (era) =>
        Effect.gen(function* () {
          const auditLog = yield* AuditLog.AuditLog;
          const { userId, membership, member, secret } = yield* TestServer.harness(`agent-client-${era}`);
          yield* addAlpha(membership, userId);

          // A 2025-era client names itself in `initialize` only; its calls are recorded with that name all the same.
          const client = yield* connectWith(secret, {}, { name: "Claude Code", version: "2.1.0" }, era);
          yield* client.callTool("alpha__echo", { text: "hi" });

          const [entry] = yield* auditLog.list(member, 10);
          expect(entry?.agent).toEqual({
            harness: "claude-code",
            harnessDefinition: null,
            name: "Claude Code",
            version: "2.1.0",
            launch: null,
          });
        }).pipe(Effect.scoped),
    );

    it.effect("filters by any of several values per column, pages by cursor, and lists the values to filter by", () =>
      Effect.gen(function* () {
        const auditLog = yield* AuditLog.AuditLog;
        const org = { id: "org-audit-filter", name: "Audit filter" };
        const owner = yield* TestServer.harness("audit-owner", {
          organization: { ...org, role: "owner" },
          client: "owner-laptop",
        });
        const member = yield* TestServer.harness("audit-member", {
          organization: { ...org, role: "member" },
          client: "member-desktop",
        });
        const call = (
          who: typeof owner,
          resourceId: string | null,
          tool: string,
          outcome: Audit.Outcome,
          agent?: Audit.Agent,
        ) =>
          auditLog.record(
            {
              organizationId: who.membership.id,
              userId: who.userId,
              client: { id: who.clientId, name: who.clientName },
              resourceId: resourceId === null ? null : rid(resourceId),
              tool,
              agent,
            },
            outcome,
            12,
          );
        const codexLb: Audit.Agent = {
          harness: "codex",
          harnessDefinition: "codex-lb",
          name: null,
          version: null,
          launch: "s-1",
        };
        // Oldest first.
        yield* call(owner, "alpha", "echo", "ok", codexLb);
        yield* call(owner, "alpha", "danger", "blocked", codexLb);
        yield* call(owner, "beta", "create_issue", "error", {
          harness: "claude-code",
          harnessDefinition: null,
          name: null,
          version: null,
          launch: null,
        });
        yield* call(member, "beta", "search_issues", "ok", {
          harness: "claude-code",
          harnessDefinition: null,
          name: "Claude Code",
          version: "2.1.0",
          launch: null,
        });
        yield* call(owner, null, "rename_organization", "ok");

        const asOwner = yield* clientAs(owner.userId);
        const tools = (query: typeof Audit.Query.Type) =>
          Effect.map(asOwner.audit.list({ query }), (entries) => entries.map((entry) => entry.tool));

        expect(yield* tools({})).toEqual(["rename_organization", "search_issues", "create_issue", "danger", "echo"]);
        expect(yield* tools({ server: ["alpha", Audit.hubServer] })).toEqual(["rename_organization", "danger", "echo"]);
        expect(yield* tools({ server: ["beta"], outcome: ["error"] })).toEqual(["create_issue"]);
        expect(yield* tools({ outcome: ["ok", "blocked"], server: ["alpha"] })).toEqual(["danger", "echo"]);
        expect(yield* tools({ tool: ["echo", "search_issues"] })).toEqual(["search_issues", "echo"]);
        expect(yield* tools({ harness: ["codex-lb"] })).toEqual(["danger", "echo"]);
        // An agent without a harness definition goes by its harness.
        expect(yield* tools({ harness: ["claude-code"] })).toEqual(["search_issues", "create_issue"]);
        expect(yield* tools({ user: [member.userId] })).toEqual(["search_issues"]);
        expect(yield* tools({ client: [member.clientId, owner.clientId], tool: ["search_issues", "danger"] })).toEqual([
          "search_issues",
          "danger",
        ]);
        expect(yield* tools({ server: [] })).toHaveLength(5);

        const first = yield* asOwner.audit.list({ query: { limit: 2 } });
        expect(first.map((entry) => entry.tool)).toEqual(["rename_organization", "search_issues"]);
        const second = yield* asOwner.audit.list({ query: { limit: 2, before: after(first) } });
        expect(second.map((entry) => entry.tool)).toEqual(["create_issue", "danger"]);
        expect(yield* tools({ limit: 2, before: after(second) })).toEqual(["echo"]);
        expect(yield* tools({ limit: 2, before: after(second), server: ["beta"] })).toEqual([]);

        const facets = yield* asOwner.audit.facets();
        expect(facets.users.map((user) => user.id).toSorted()).toEqual([owner.userId, member.userId].toSorted());
        expect(facets.clients.map((client) => client.name).toSorted()).toEqual(["member-desktop", "owner-laptop"]);
        expect(facets.servers.toSorted()).toEqual([Audit.hubServer, "alpha", "beta"].toSorted());
        expect(facets.tools).toContainEqual({ server: "beta", tool: "search_issues" });
        expect(facets.tools).toContainEqual({ server: Audit.hubServer, tool: "rename_organization" });
        expect(facets.tools).toHaveLength(5);
        expect(facets.harnesses).toHaveLength(2);
        expect(facets.harnesses).toContainEqual({ name: "claude-code", harness: "claude-code" });
        expect(facets.harnesses).toContainEqual({ name: "codex-lb", harness: "codex" });
        expect(facets.outcomes).toEqual(["ok", "error", "blocked"]);

        // A member sees only their own calls, whatever the filter asks for, and only their own values to filter by.
        const asMember = yield* clientAs(member.userId);
        expect((yield* asMember.audit.list({ query: {} })).map((entry) => entry.tool)).toEqual(["search_issues"]);
        expect(yield* asMember.audit.list({ query: { user: [owner.userId] } })).toEqual([]);
        const own = yield* asMember.audit.facets();
        expect(own.users.map((user) => user.id)).toEqual([member.userId]);
        expect(own.servers).toEqual(["beta"]);
        expect(own.outcomes).toEqual(["ok"]);
      }),
    );
  });
});
