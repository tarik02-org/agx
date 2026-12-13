import * as HubApi from "@agx-hub/domain/HubApi";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Configuration from "../src/Configuration.ts";
import * as Clients from "../src/Clients.ts";
import * as Organizations from "../src/Organizations.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

/** The IDs of the resources a `hub_get_context` or `hub_set_context` result reports selected. */
const selectedIds = (result: { readonly structuredContent?: unknown }) =>
  // SAFETY: both tools answer a `ContextSummary`.
  ((result.structuredContent as { selected: ReadonlyArray<{ id: string }> } | undefined)?.selected ?? []).map(
    (entry) => entry.id,
  );

/** A raw `initialize` POST to `/mcp`, to look at the HTTP answer itself. */
const postMcp = (authorization?: string) =>
  Effect.gen(function* () {
    const url = yield* TestServer.url;
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.post(`${url}/mcp`).pipe(
      HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
      (base) =>
        authorization === undefined ? base : HttpClientRequest.setHeader(base, "authorization", authorization),
      HttpClientRequest.bodyJsonUnsafe({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }),
    );
    return yield* client.execute(request);
  }).pipe(Effect.provide(FetchHttpClient.layer));

const organization = { id: "org-acme", name: "Acme", role: "owner" as const };
// SAFETY: the ID of `organization`.
const acme = organization.id as Session.OrganizationId;

describe("/mcp", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("answers a request without a token with 401 and where to find the authorization server", () =>
      Effect.gen(function* () {
        const response = yield* postMcp();
        expect(response.status).toBe(401);
        const challenge = response.headers["www-authenticate"] ?? "";
        expect(challenge).toMatch(/^Bearer /);
        expect(challenge).toContain(
          'resource_metadata="http://localhost:4380/.well-known/oauth-protected-resource/mcp"',
        );
        expect(challenge).not.toContain("invalid_token");

        const url = yield* TestServer.url;
        const metadata = yield* HttpClient.get(`${url}/.well-known/oauth-protected-resource/mcp`).pipe(
          Effect.flatMap((answer) => answer.json),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(metadata).toMatchObject({
          resource: "http://localhost:4380/mcp",
          authorization_servers: ["http://localhost:4380/api/auth"],
        });
      }),
    );

    it.effect("reports an unknown token as invalid_token", () =>
      Effect.gen(function* () {
        const response = yield* postMcp(`Bearer ${Clients.secretPrefix}unknown`);
        expect(response.status).toBe(401);
        expect(response.headers["www-authenticate"]).toContain('error="invalid_token"');
      }),
    );

    it.effect("serves hub_whoami with the user, organization and client of an API token", () =>
      Effect.gen(function* () {
        const alice = yield* TestServer.seedUser("alice", { organization });
        const created = yield* TestServer.createToken(
          alice,
          {
            name: "laptop token",
            client: Client.ClientChoice.cases.New.make({ name: "alice-laptop" }),
          },
          acme,
        );

        const client = yield* TestServer.connect(created.secret);
        expect((yield* client.listTools).map((tool) => tool.name)).toEqual([
          "hub_whoami",
          "hub_get_context",
          "hub_set_context",
          "hub_call_start",
          "hub_call_status",
          "hub_call_wait",
          "hub_call_list",
          "hub_call_watch",
        ]);
        const result = yield* client.callTool("hub_whoami");
        expect(result.structuredContent).toMatchObject({
          user: { id: "alice", email: "alice@example.com" },
          organization: { id: "org-acme", name: "Acme", role: "owner" },
          client: { id: created.token.client.id, name: "alice-laptop" },
          credential: { kind: "api_token", api_token_id: created.token.id },
        });
        const initialized = yield* postMcp(`Bearer ${created.secret}`);
        expect(yield* initialized.text).toContain('"serverInfo":{"name":"agx-hub","version":"1.2.3"');
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a token once it is revoked", () =>
      Effect.gen(function* () {
        const bob = yield* TestServer.seedUser("bob", { organization });
        const created = yield* TestServer.createToken(
          bob,
          {
            name: "ci",
            client: Client.ClientChoice.cases.New.make({ name: "ci" }),
          },
          acme,
        );
        expect((yield* postMcp(`Bearer ${created.secret}`)).status).toBe(200);

        yield* (yield* Clients.Clients).revokeApiToken(bob, created.token.client.id, created.token.id);
        const response = yield* postMcp(`Bearer ${created.secret}`);
        expect(response.status).toBe(401);
        expect(response.headers["www-authenticate"]).toContain('error="invalid_token"');
      }),
    );

    it.effect("serves hub_whoami for an OAuth access token with the client its grant records", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const clients = yield* Clients.Clients;
        const carol = yield* TestServer.seedUser("carol", { organization });
        const desktop = yield* clients.create(carol, { name: "carol-desktop" }, acme);
        // What Better Auth's authorization server stores for a grant consented on `desktop` (see `Auth`).
        const token = "opaque-access-token";
        const stored = Base64Url.encode(
          yield* Digest.Digest.use((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(token))).pipe(
            Effect.provide(Digest.layerWebCrypto),
          ),
        );
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('c1', 'harness', '[]'::jsonb)`;
        yield* sql`
          INSERT INTO oauth_access_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
          VALUES ('at1', ${stored}, 'harness', ${carol}, ${desktop.id}, '[]'::jsonb, now(), now() + interval '1 hour')
        `;

        const client = yield* TestServer.connect(token);
        const result = yield* client.callTool("hub_whoami");
        expect(result.structuredContent).toMatchObject({
          user: { id: "carol" },
          client: { id: desktop.id, name: "carol-desktop" },
          credential: { kind: "oauth", oauth_client_id: "harness", oauth_client_name: null },
        });

        // deleting the client revokes its grants
        yield* clients.remove(carol, desktop.id);
        expect((yield* postMcp(`Bearer ${token}`)).status).toBe(401);
      }).pipe(Effect.scoped),
    );

    it.effect("recomputes the selection and instructions when the agent sets its context", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const dana = yield* TestServer.seedUser("dana", {
          organization: { id: "org-ctx", name: "Ctx", role: "owner" },
        });
        const membership = yield* organizations.membership(dana).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        const orgId = membership.id;
        yield* TestServer.createResource(
          orgId,
          {
            id: rid("house-style"),
            name: "House style",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({ content: "Write tests first.", order: 100 }),
          },
          null,
        );
        yield* TestServer.createResource(
          orgId,
          {
            id: rid("acme-notes"),
            name: "Acme notes",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({
              content: "Acme deploys on Fridays.",
              order: 500,
            }),
          },
          null,
        );
        yield* TestServer.createResource(
          orgId,
          {
            id: rid("jira"),
            name: "Jira",
            description: "",
            spec: Resource.ResourceSpec.cases.McpServer.make({
              url: "https://jira.example/mcp",
              auth: [
                Resource.McpAuthMethod.cases.OAuth.make({
                  key: "oauth",
                  label: "OAuth",
                  settings: { clientId: null, scopes: "", redirect: "hub", loopbackPort: 3000 },
                }),
              ],
              policy: Resource.defaultPolicy,
            }),
          },
          null,
        );
        const add = (owner: Rule.Owner, when: Rule.Conditions, resourceId: string) =>
          configuration.createRule(membership, dana, {
            name: `Enable ${resourceId}`,
            owner,
            when,
            on: [Bundle.Item.cases.Resource.make({ resourceId: rid(resourceId) })],
            mode: "default",
          });
        yield* add(Rule.Owner.cases.Org.make({}), {}, "house-style");
        const me = Rule.Owner.cases.User.make({});
        yield* add(me, { path: ["/work/acme"] }, "acme-notes");
        yield* add(me, { path: ["/work/acme"] }, "jira");
        const created = yield* TestServer.createToken(
          dana,
          {
            name: "agent",
            client: Client.ClientChoice.cases.New.make({ name: "dana-laptop" }),
          },
          membership.id,
        );

        const before = yield* TestServer.connect(created.secret);
        expect(before.instructions).toBe("## House style\n\nWrite tests first.");
        const initial = yield* before.callTool("hub_get_context");
        expect(initial.structuredContent).toMatchObject({
          client: { name: "dana-laptop" },
          launch: null,
          context: { kind: "none" },
        });
        expect(selectedIds(initial)).toEqual(["house-style"]);

        const set = yield* before.callTool("hub_set_context", { path: "/work/acme/api" });
        expect(set.structuredContent).toMatchObject({
          context: { kind: "path", path: "/work/acme/api" },
        });
        expect(selectedIds(set)).toEqual(["jira", "acme-notes", "house-style"]);
        // SAFETY: `hub_set_context` answers a `ContextSummary`.
        expect((set.structuredContent as { selected: ReadonlyArray<unknown> }).selected[0]).toEqual({
          id: "jira",
          kind: "mcp_server",
          name: "Jira",
          description: "",
          url: "https://jira.example/mcp",
          connections: ["default"],
          provenance: ['"Enable jira" (me when path /work/acme): add -> included'],
        });
        // dana has not signed in to Jira: none of its tools, and a link to connect it
        expect(set.structuredContent).toMatchObject({
          servers: [
            {
              id: "jira",
              status: "needs_connection",
              tools: 0,
              connect_url: "http://localhost:4380/connections?connect=jira",
            },
          ],
        });

        // the context is kept for the credential: the next connection starts in it
        const after = yield* TestServer.connect(created.secret);
        // by order (house-style has 100), not by ID
        expect(after.instructions).toBe(
          "## House style\n\nWrite tests first.\n\n## Acme notes\n\nAcme deploys on Fridays.",
        );
        expect(selectedIds(yield* after.callTool("hub_get_context"))).toEqual(["jira", "acme-notes", "house-style"]);

        // a named session keeps its own context
        const other = yield* TestServer.connect(created.secret, { launch: "second-agent" });
        const separate = yield* other.callTool("hub_get_context");
        expect(separate.structuredContent).toMatchObject({
          launch: "second-agent",
          context: { kind: "none" },
        });

        // leaving the project drops what it added
        yield* other.callTool("hub_set_context", { git_remote: "git@github.com:acme/api.git" });
        expect(selectedIds(yield* other.callTool("hub_get_context"))).toEqual(["house-style"]);
        expect(selectedIds(yield* after.callTool("hub_get_context"))).toEqual(["jira", "acme-notes", "house-style"]);

        const both = yield* before.callTool("hub_set_context", {
          path: "/work/acme/api",
          git_remote: "git@github.com:acme/api.git",
        });
        expect(both.structuredContent).toMatchObject({
          context: { kind: "path", path: "/work/acme/api", git_remote: "git@github.com:acme/api.git" },
        });
        const invalid = yield* before.callTool("hub_set_context", {}).pipe(Effect.flip);
        expect(invalid.message).toContain("Pass path, git_remote or signals");
      }).pipe(Effect.scoped),
    );

    it.effect("acts in the organization of the credential's client, while the user is a member of it", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const clients = yield* Clients.Clients;
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const yuri = yield* TestServer.seedUser("yuri", {
          organization: { id: "org-y1", name: "First", role: "owner" },
        });
        // Joined later, so "the first membership" would be org-y1.
        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('org-y2', 'Second', 'org-y2', now())`;
        yield* sql`
          INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES ('yuri-org-y2', 'org-y2', ${yuri}, 'member', now() + interval '1 hour')
        `;
        const memberships = yield* Effect.forEach(["org-y1", "org-y2"], (id) =>
          // SAFETY: the organizations inserted above.
          organizations.membershipIn(yuri, id as Session.OrganizationId).pipe(Effect.flatMap(Effect.fromOption)),
        ).pipe(Effect.orDie);
        for (const membership of memberships) {
          const id = rid(`${membership.id}-notes`);
          yield* TestServer.createResource(
            membership.id,
            {
              id,
              name: membership.name,
              description: "",
              spec: Resource.ResourceSpec.cases.Instructions.make({
                content: `${membership.name} notes.`,
                order: 500,
              }),
            },
            null,
          );
          // as an owner would add it: yuri is a plain member of the second organization
          yield* configuration.createRule(
            { id: membership.id, name: membership.name, slug: membership.slug, role: "owner" },
            yuri,
            {
              name: `Enable ${id}`,
              owner: Rule.Owner.cases.Org.make({}),
              on: [Bundle.Item.cases.Resource.make({ resourceId: id })],
              mode: "default",
            },
          );
        }
        const [, second] = memberships;
        if (second === undefined) {
          return yield* Effect.die("no second membership");
        }
        const created = yield* TestServer.createToken(
          yuri,
          { name: "agent", client: Client.ClientChoice.cases.New.make({ name: "yuri-laptop" }) },
          second.id,
        );

        const client = yield* TestServer.connect(created.secret);
        expect(client.instructions).toBe("## Second\n\nSecond notes.");
        expect((yield* client.callTool("hub_whoami")).structuredContent).toMatchObject({
          user: { id: "yuri" },
          organization: { id: "org-y2", name: "Second", role: "member" },
          client: { name: "yuri-laptop" },
        });
        expect(selectedIds(yield* client.callTool("hub_get_context"))).toEqual(["org-y2-notes"]);

        // an OAuth grant on a client of the second organization acts there too
        const desktop = yield* clients.create(yuri, { name: "yuri-desktop" }, second.id);
        const token = "yuri-access-token";
        const stored = Base64Url.encode(
          yield* Digest.Digest.use((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(token))).pipe(
            Effect.provide(Digest.layerWebCrypto),
          ),
        );
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('c2', 'yuri-harness', '[]'::jsonb)`;
        yield* sql`
          INSERT INTO oauth_access_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
          VALUES ('at2', ${stored}, 'yuri-harness', ${yuri}, ${desktop.id}, '[]'::jsonb, now(), now() + interval '1 hour')
        `;
        const granted = yield* TestServer.connect(token);
        expect((yield* granted.callTool("hub_whoami")).structuredContent).toMatchObject({
          organization: { id: "org-y2" },
          client: { id: desktop.id },
        });
        expect(selectedIds(yield* granted.callTool("hub_get_context"))).toEqual(["org-y2-notes"]);

        // once the user leaves the second organization, its credentials act in none, not in the first one
        yield* sql`DELETE FROM members WHERE id = 'yuri-org-y2'`;
        const left = yield* TestServer.connect(created.secret);
        expect((yield* left.callTool("hub_whoami")).structuredContent).toMatchObject({
          user: { id: "yuri" },
          organization: null,
        });
        expect(left.instructions ?? "").toBe("");
        expect(selectedIds(yield* left.callTool("hub_get_context"))).toEqual([]);
        const leftGrant = yield* TestServer.connect(token);
        expect((yield* leftGrant.callTool("hub_whoami")).structuredContent).toMatchObject({ organization: null });
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the harness a client names and lets harness conditions match it", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const sql = yield* SqlClient.SqlClient;
        const hana = yield* TestServer.seedUser("hana", {
          organization: { id: "org-h", name: "H", role: "owner" },
        });
        const membership = yield* organizations.membership(hana).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        yield* TestServer.createResource(
          membership.id,
          {
            id: rid("codex-notes"),
            name: "Codex notes",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({ content: "Only for Codex.", order: 500 }),
          },
          null,
        );
        yield* configuration.createRule(membership, hana, {
          name: "Codex notes rule",
          owner: Rule.Owner.cases.User.make({}),
          when: { signals: ["harness:codex"] },
          on: [Bundle.Item.cases.Resource.make({ resourceId: rid("codex-notes") })],
          mode: "default",
        });
        const created = yield* TestServer.createToken(
          hana,
          { name: "agent", client: Client.ClientChoice.cases.New.make({ name: "hana-laptop" }) },
          membership.id,
        );
        const as = (name: string) =>
          Effect.flatMap(TestServer.url, (url) =>
            TestServer.mcpClient({
              url: `${url}/mcp`,
              headers: { authorization: `Bearer ${created.secret}` },
              clientInfo: { name, version: "1" },
            }),
          ).pipe(Effect.provide(FetchHttpClient.layer));

        const codex = yield* as("codex-mcp-client");
        expect(codex.instructions).toBe("## Codex notes\n\nOnly for Codex.");
        const context = yield* codex.callTool("hub_get_context");
        expect(context.structuredContent).toMatchObject({ harness: "codex", tool_loading: "native" });
        expect(selectedIds(context)).toEqual(["codex-notes"]);
        const [kept] = yield* sql<{ harness: string | null }>`SELECT harness FROM mcp_contexts WHERE user_id = ${hana}`;
        expect(kept?.harness).toBe("codex");

        const other = yield* as("Claude Code");
        expect(other.instructions ?? "").toBe("");
        expect((yield* other.callTool("hub_get_context")).structuredContent).toMatchObject({ harness: "claude-code" });
      }).pipe(Effect.scoped),
    );

    it.effect("selects by the context a launcher sends in headers from the first request, until hub_set_context", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const sql = yield* SqlClient.SqlClient;
        const jo = yield* TestServer.seedUser("jo", { organization: { id: "org-j", name: "J", role: "owner" } });
        const membership = yield* organizations.membership(jo).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        const notes = (id: string, content: string, order: number) =>
          TestServer.createResource(
            membership.id,
            {
              id: rid(id),
              name: id,
              description: "",
              spec: Resource.ResourceSpec.cases.Instructions.make({ content, order }),
            },
            null,
          );
        yield* notes("path-notes", "In the api directory.", 100);
        yield* notes("remote-notes", "In the acme repository.", 200);
        yield* notes("tag-notes", "Tagged project:api.", 300);
        const add = (when: Rule.Conditions, resourceId: string) =>
          configuration.createRule(membership, jo, {
            name: `Enable ${resourceId}`,
            owner: Rule.Owner.cases.User.make({}),
            when,
            on: [Bundle.Item.cases.Resource.make({ resourceId: rid(resourceId) })],
            mode: "default",
          });
        yield* add({ path: ["/work/acme/api"] }, "path-notes");
        yield* add({ gitRemote: ["github.com/acme/*"] }, "remote-notes");
        yield* add({ signals: ["project:api"] }, "tag-notes");
        const created = yield* TestServer.createToken(
          jo,
          { name: "agent", client: Client.ClientChoice.cases.New.make({ name: "jo-laptop" }) },
          membership.id,
        );
        const launched = (session: string) =>
          Effect.flatMap(TestServer.url, (url) =>
            TestServer.mcpClient({
              url: `${url}/mcp`,
              headers: {
                authorization: `Bearer ${created.secret}`,
                "x-agx-launch": session,
                "X-Agx-Cwd": encodeURIComponent("/work/acme/api"),
                "X-Agx-Git-Remote": encodeURIComponent("git@github.com:acme/api.git"),
                "X-Agx-Tags": ["project:api", "client:build-server"].map(encodeURIComponent).join(","),
              },
            }),
          ).pipe(Effect.provide(FetchHttpClient.layer));

        const client = yield* launched("one");
        expect(client.instructions).toBe(
          "## path-notes\n\nIn the api directory.\n\n## remote-notes\n\nIn the acme repository.\n\n## tag-notes\n\nTagged project:api.",
        );
        const initial = yield* client.callTool("hub_get_context");
        expect(initial.structuredContent).toMatchObject({
          context: { kind: "path", path: "/work/acme/api", git_remote: "git@github.com:acme/api.git" },
          request_signals: [],
          headers: { signals: ["project:api"] },
        });
        // SAFETY: `hub_get_context` answers a `ContextSummary`.
        const signals = (initial.structuredContent as { signals: ReadonlyArray<string> }).signals;
        expect(signals).toContain("project:api");
        expect(signals).not.toContain("client:build-server");
        // headers are read per request, not kept
        const [kept] = yield* sql<{ context: unknown }>`SELECT context FROM mcp_contexts WHERE user_id = ${jo}`;
        expect(kept?.context ?? Selection.Context.cases.None.make({})).toEqual(Selection.Context.cases.None.make({}));

        // hub_set_context wins over the headers' context; their signals still join the client's
        const moved = yield* client.callTool("hub_set_context", { path: "/work/other", signals: ["extra"] });
        expect(moved.structuredContent).toMatchObject({
          context: { kind: "path", path: "/work/other" },
          request_signals: ["extra"],
        });
        expect(selectedIds(moved)).toEqual(["tag-notes"]);
        expect(selectedIds(yield* client.callTool("hub_get_context"))).toEqual(["tag-notes"]);
      }).pipe(Effect.scoped),
    );

    it.effect("takes the harness and its definition's name from a launcher's headers over clientInfo", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const sql = yield* SqlClient.SqlClient;
        const lev = yield* TestServer.seedUser("lev", { organization: { id: "org-l", name: "L", role: "owner" } });
        const membership = yield* organizations.membership(lev).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        yield* TestServer.createResource(
          membership.id,
          {
            id: rid("lb-notes"),
            name: "LB notes",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({ content: "Through the load balancer.", order: 500 }),
          },
          null,
        );
        yield* configuration.createRule(membership, lev, {
          name: "LB notes rule",
          owner: Rule.Owner.cases.User.make({}),
          when: { signals: ["harness:codex", "harness-def:codex-lb"] },
          on: [Bundle.Item.cases.Resource.make({ resourceId: rid("lb-notes") })],
          mode: "default",
        });
        const created = yield* TestServer.createToken(
          lev,
          { name: "agent", client: Client.ClientChoice.cases.New.make({ name: "lev-laptop" }) },
          membership.id,
        );
        const launched = (headers: Record<string, string>) =>
          Effect.flatMap(TestServer.url, (url) =>
            TestServer.mcpClient({
              url: `${url}/mcp`,
              headers: { authorization: `Bearer ${created.secret}`, ...headers },
              clientInfo: { name: "agx", version: "1" },
            }),
          ).pipe(Effect.provide(FetchHttpClient.layer));

        const client = yield* launched({
          "x-agx-harness": "codex",
          "x-agx-harness-definition": "codex-lb",
          "x-agx-tags": encodeURIComponent("harness-def:other"),
        });
        expect(client.instructions).toBe("## LB notes\n\nThrough the load balancer.");
        const context = yield* client.callTool("hub_set_context", { signals: ["harness-def:claimed", "project:foo"] });
        expect(context.structuredContent).toMatchObject({
          harness: "codex",
          headers: { harness: "codex", harness_definition: "codex-lb", signals: [] },
        });
        // SAFETY: `hub_set_context` answers a `ContextSummary`.
        const signals = (context.structuredContent as { signals: ReadonlyArray<string> }).signals;
        expect(signals).toEqual(expect.arrayContaining(["harness:codex", "harness-def:codex-lb", "project:foo"]));
        expect(signals.filter((signal) => signal.startsWith("harness"))).toEqual([
          "harness-def:codex-lb",
          "harness:codex",
        ]);
        expect(selectedIds(context)).toEqual(["lb-notes"]);
        const [kept] = yield* sql<{ harness: string | null }>`SELECT harness FROM mcp_contexts WHERE user_id = ${lev}`;
        expect(kept?.harness).toBe("codex");

        const malformed = yield* launched({ "x-agx-harness": "Not A Harness", "x-agx-harness-definition": "a b" });
        const fallback = yield* malformed.callTool("hub_get_context");
        expect(fallback.structuredContent).toMatchObject({
          harness: "agx",
          headers: { harness: null, harness_definition: null },
        });
        expect(selectedIds(fallback)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("ignores client: and harness: tags a client or credential claims for itself", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const ivo = yield* TestServer.seedUser("ivo", { organization: { id: "org-i", name: "I", role: "owner" } });
        const membership = yield* organizations.membership(ivo).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        yield* TestServer.createResource(
          membership.id,
          {
            id: rid("build-secrets"),
            name: "Build secrets",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({ content: "Only on the build server.", order: 500 }),
          },
          null,
        );
        yield* configuration.createRule(membership, ivo, {
          name: "Build secrets rule",
          owner: Rule.Owner.cases.User.make({}),
          when: { signals: ["client:build-server"] },
          on: [Bundle.Item.cases.Resource.make({ resourceId: rid("build-secrets") })],
          mode: "default",
        });
        const created = yield* TestServer.createToken(
          ivo,
          {
            name: "agent",
            client: Client.ClientChoice.cases.New.make({ name: "ivo-laptop" }),
            signals: ["client:build-server", "ci"],
          },
          membership.id,
        );
        const client = yield* TestServer.connect(created.secret);
        const claimed = yield* client.callTool("hub_set_context", {
          signals: ["client:build-server", "harness:codex", "project:foo"],
        });
        expect(selectedIds(claimed)).toEqual([]);
        // SAFETY: `hub_set_context` answers a `ContextSummary`.
        const signals = (claimed.structuredContent as { signals: ReadonlyArray<string> }).signals;
        expect(signals).toContain("ci");
        expect(signals).toContain("project:foo");
        expect(signals).toContain("client:ivo-laptop");
        expect(signals).not.toContain("client:build-server");
        expect(signals).not.toContain("harness:codex");
      }).pipe(Effect.scoped),
    );

    it.effect("answers the API without a session with 401", () =>
      Effect.gen(function* () {
        const client = yield* HttpApiClient.make(HubApi.HubApi);
        const error = yield* client.session.me().pipe(Effect.flip);
        expect(error._tag).toBe("Unauthorized");
        expect(yield* client.system.health()).toEqual({ status: "ok", version: "1.2.3" });
      }),
    );
  });
});

describe("/mcp server instructions within the budget", () => {
  it.layer(TestServer.layerWith({}, { instructionsBudget: 1000 }))((it) => {
    it.effect("serves whole instructions in order and the rest as the instructions skill", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const una = yield* TestServer.harness("una");
        const orgId = una.membership.id;
        const addInstructions = (id: string, name: string, content: string, order: number) =>
          Effect.gen(function* () {
            yield* TestServer.createResource(
              orgId,
              {
                id: rid(id),
                name,
                description: "",
                spec: Resource.ResourceSpec.cases.Instructions.make({ content, order }),
              },
              null,
            );
            yield* configuration.createRule(una.membership, una.userId, {
              name: `Enable ${id}`,
              owner: Rule.Owner.cases.Org.make({}),
              when: {},
              on: [Bundle.Item.cases.Resource.make({ resourceId: rid(id) })],
              mode: "default",
            });
          });

        yield* addInstructions("style", "House style", "Write tests first.", 100);
        const small = yield* TestServer.connect(una.secret);
        expect(small.instructions).toBe("## House style\n\nWrite tests first.");
        expect((yield* small.listTools).map((tool) => tool.name)).not.toContain("hub_get_skill");

        const review = `Review checklist. ${"Check every branch. ".repeat(20)}`.trim();
        const release = `Release steps. ${"Tag, build, publish. ".repeat(25)}`.trim();
        const glossary = `Glossary. ${"A term and its meaning. ".repeat(4)}`.trim();
        yield* addInstructions("review", "Review checklist", review, 200);
        yield* addInstructions("release", "Release steps", release, 300);
        yield* addInstructions("glossary", "Glossary", glossary, 400);

        const client = yield* TestServer.connect(una.secret);
        const text = client.instructions ?? "";
        expect(text.length).toBeLessThanOrEqual(1000);
        // whole or not at all, in order; release would crowd out the pointer, glossary still fits after it
        expect(text.startsWith("## More instructions")).toBe(true);
        expect(
          text.endsWith(
            `\n\n## House style\n\nWrite tests first.\n\n## Review checklist\n\n${review}\n\n## Glossary\n\n${glossary}`,
          ),
        ).toBe(true);
        expect(text).not.toContain("Tag, build");
        expect(text).toContain("- Release steps\n");
        expect(text).toContain('hub_get_skill {"name":"instructions"}');

        const fromTool = yield* client.callTool("hub_get_skill", { name: "instructions" });
        const skillMd = fromTool.content[0];
        expect(skillMd?.type === "text" ? skillMd.text : "").toContain(`## Release steps\n\n${release}\n`);
        const listed = yield* client.callTool("hub_list_skills");
        expect(listed.structuredContent).toMatchObject({ skills: [{ name: "instructions" }] });

        expect(client.supportsSkills).toBe(true);
        const entries = yield* client.listSkills;
        expect(entries.map((entry) => entry.uri)).toEqual(["skill://instructions/SKILL.md"]);
        expect(entries[0]?.frontmatter).toMatchObject({ name: "instructions" });
        const read = yield* client.readSkill("skill://instructions/SKILL.md");
        expect(read.verified).toBe(true);
        expect(read.text).toContain(`## Release steps\n\n${release}\n`);
        expect(read.text).not.toContain(review);

        // A launcher delivering instructions natively asks for the full text and gets no overflow skill.
        const withHeaders = (headers: Record<string, string>) =>
          Effect.flatMap(TestServer.url, (url) =>
            TestServer.mcpClient({
              url: `${url}/mcp`,
              headers: { authorization: `Bearer ${una.secret}`, ...headers },
            }),
          ).pipe(Effect.provide(FetchHttpClient.layer));

        const full = yield* withHeaders({ "X-Agx-Instructions": "full" });
        expect(full.instructions).toBe(
          [
            "## House style\n\nWrite tests first.",
            `## Review checklist\n\n${review}`,
            `## Release steps\n\n${release}`,
            `## Glossary\n\n${glossary}`,
          ].join("\n\n"),
        );
        expect(full.instructions).not.toContain("## More instructions");
        expect((yield* full.listTools).map((tool) => tool.name)).not.toContain("hub_get_skill");
        expect(full.supportsSkills).toBe(false);

        // Unrecognized header values keep the budget.
        const ignored = yield* withHeaders({ "X-Agx-Instructions": "partial" });
        expect(ignored.instructions?.startsWith("## More instructions")).toBe(true);
      }).pipe(Effect.scoped),
    );
  });
});
