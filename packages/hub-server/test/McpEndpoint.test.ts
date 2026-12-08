import { HubApi, Bundle, Machine, Resource, Rule, Selection } from "@agx-hub/domain";
import type { Session } from "@agx-hub/domain";
import { McpClient } from "@agx-hub/mcp";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as ApiTokens from "../src/ApiTokens.ts";
import * as Configuration from "../src/Configuration.ts";
import * as HarnessAuth from "../src/HarnessAuth.ts";
import * as Machines from "../src/Machines.ts";
import * as Organizations from "../src/Organizations.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

/** The IDs of the resources a `get_context` or `set_context` result reports selected. */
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
        const response = yield* postMcp(`Bearer ${ApiTokens.secretPrefix}unknown`);
        expect(response.status).toBe(401);
        expect(response.headers["www-authenticate"]).toContain('error="invalid_token"');
      }),
    );

    it.effect("serves whoami with the user, organization and machine of an API token", () =>
      Effect.gen(function* () {
        const tokens = yield* ApiTokens.ApiTokens;
        const alice = yield* TestServer.seedUser("alice", { organization });
        const created = yield* tokens.create(
          alice,
          {
            name: "laptop token",
            machine: Machine.MachineChoice.cases.New.make({ name: "alice-laptop" }),
          },
          acme,
        );

        const client = yield* TestServer.connect(created.secret);
        expect((yield* client.listTools).map((tool) => tool.name)).toEqual(["whoami", "get_context", "set_context"]);
        const result = yield* client.callTool("whoami");
        expect(result.structuredContent).toMatchObject({
          user: { id: "alice", email: "alice@example.com" },
          organization: { id: "org-acme", name: "Acme", role: "owner" },
          machine: { id: created.token.machine.id, name: "alice-laptop" },
          credential: HarnessAuth.HarnessCredential.cases.ApiToken.make({ tokenId: created.token.id }),
        });
        const initialized = yield* postMcp(`Bearer ${created.secret}`);
        expect(yield* initialized.text).toContain('"serverInfo":{"name":"agx-hub","version":"1.2.3"');
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a token once it is revoked", () =>
      Effect.gen(function* () {
        const tokens = yield* ApiTokens.ApiTokens;
        const bob = yield* TestServer.seedUser("bob", { organization });
        const created = yield* tokens.create(
          bob,
          {
            name: "ci",
            machine: Machine.MachineChoice.cases.New.make({ name: "ci" }),
          },
          acme,
        );
        expect((yield* postMcp(`Bearer ${created.secret}`)).status).toBe(200);

        yield* tokens.revoke(bob, created.token.id);
        const response = yield* postMcp(`Bearer ${created.secret}`);
        expect(response.status).toBe(401);
        expect(response.headers["www-authenticate"]).toContain('error="invalid_token"');
      }),
    );

    it.effect("serves whoami for an OAuth access token with the machine its grant records", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const machines = yield* Machines.Machines;
        const carol = yield* TestServer.seedUser("carol", { organization });
        const desktop = yield* machines.create(carol, "carol-desktop", acme);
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
        const result = yield* client.callTool("whoami");
        expect(result.structuredContent).toMatchObject({
          user: { id: "carol" },
          machine: { id: desktop.id, name: "carol-desktop" },
          credential: HarnessAuth.HarnessCredential.cases.OAuth.make({ clientId: "harness", clientName: null }),
        });

        // deleting the machine revokes its grants
        yield* machines.remove(carol, desktop.id);
        expect((yield* postMcp(`Bearer ${token}`)).status).toBe(401);
      }).pipe(Effect.scoped),
    );

    it.effect("recomputes the selection and instructions when the agent sets its context", () =>
      Effect.gen(function* () {
        const tokens = yield* ApiTokens.ApiTokens;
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
            owner,
            when,
            action: "add",
            targets: [Bundle.Item.cases.Resource.make({ resourceId: rid(resourceId) })],
            mode: "default",
          });
        yield* add(Rule.Owner.cases.Org.make({}), {}, "house-style");
        const me = Rule.Owner.cases.User.make({});
        yield* add(me, { path: ["/work/acme"] }, "acme-notes");
        yield* add(me, { path: ["/work/acme"] }, "jira");
        const created = yield* tokens.create(
          dana,
          {
            name: "agent",
            machine: Machine.MachineChoice.cases.New.make({ name: "dana-laptop" }),
          },
          membership.id,
        );

        const before = yield* TestServer.connect(created.secret);
        expect(before.instructions).toBe("## House style\n\nWrite tests first.");
        const initial = yield* before.callTool("get_context");
        expect(initial.structuredContent).toMatchObject({
          machine: { name: "dana-laptop" },
          session: null,
          context: Selection.Context.cases.None.make({}),
        });
        expect(selectedIds(initial)).toEqual(["house-style"]);

        const set = yield* before.callTool("set_context", { path: "/work/acme/api" });
        expect(set.structuredContent).toMatchObject({
          context: Selection.Context.cases.Path.make({ path: "/work/acme/api" }),
        });
        expect(selectedIds(set)).toEqual(["jira", "acme-notes", "house-style"]);
        // SAFETY: `set_context` answers a `ContextSummary`.
        expect((set.structuredContent as { selected: ReadonlyArray<unknown> }).selected[0]).toEqual({
          id: "jira",
          kind: "McpServer",
          name: "Jira",
          description: "",
          url: "https://jira.example/mcp",
          connections: ["default"],
          provenance: ["me when path /work/acme: add -> included"],
        });
        // dana has not signed in to Jira: none of its tools, and a link to connect it
        expect(set.structuredContent).toMatchObject({
          servers: [
            {
              id: "jira",
              status: "needs_connection",
              tools: 0,
              connectUrl: "http://localhost:4380/connections?connect=jira",
            },
          ],
        });

        // the context is kept for the credential: the next connection starts in it
        const after = yield* TestServer.connect(created.secret);
        // by order (house-style has 100), not by ID
        expect(after.instructions).toBe(
          "## House style\n\nWrite tests first.\n\n## Acme notes\n\nAcme deploys on Fridays.",
        );
        expect(selectedIds(yield* after.callTool("get_context"))).toEqual(["jira", "acme-notes", "house-style"]);

        // a named session keeps its own context
        const other = yield* TestServer.connect(created.secret, { session: "second-agent" });
        const separate = yield* other.callTool("get_context");
        expect(separate.structuredContent).toMatchObject({
          session: "second-agent",
          context: Selection.Context.cases.None.make({}),
        });

        // leaving the project drops what it added
        yield* other.callTool("set_context", { gitRemote: "git@github.com:acme/api.git" });
        expect(selectedIds(yield* other.callTool("get_context"))).toEqual(["house-style"]);
        expect(selectedIds(yield* after.callTool("get_context"))).toEqual(["jira", "acme-notes", "house-style"]);

        const both = yield* before.callTool("set_context", {
          path: "/work/acme/api",
          gitRemote: "git@github.com:acme/api.git",
        });
        expect(both.structuredContent).toMatchObject({
          context: Selection.Context.cases.Path.make({
            path: "/work/acme/api",
            gitRemote: "git@github.com:acme/api.git",
          }),
        });
        const invalid = yield* before.callTool("set_context", {}).pipe(Effect.flip);
        expect(invalid.message).toContain("Pass path, gitRemote or tags");
      }).pipe(Effect.scoped),
    );

    it.effect("acts in the organization of the credential's machine, while the user is a member of it", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tokens = yield* ApiTokens.ApiTokens;
        const machines = yield* Machines.Machines;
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
              owner: Rule.Owner.cases.Org.make({}),
              action: "add",
              targets: [Bundle.Item.cases.Resource.make({ resourceId: id })],
              mode: "default",
            },
          );
        }
        const [, second] = memberships;
        if (second === undefined) {
          return yield* Effect.die("no second membership");
        }
        const created = yield* tokens.create(
          yuri,
          { name: "agent", machine: Machine.MachineChoice.cases.New.make({ name: "yuri-laptop" }) },
          second.id,
        );

        const client = yield* TestServer.connect(created.secret);
        expect(client.instructions).toBe("## Second\n\nSecond notes.");
        expect((yield* client.callTool("whoami")).structuredContent).toMatchObject({
          user: { id: "yuri" },
          organization: { id: "org-y2", name: "Second", role: "member" },
          machine: { name: "yuri-laptop" },
        });
        expect(selectedIds(yield* client.callTool("get_context"))).toEqual(["org-y2-notes"]);

        // an OAuth grant on a machine of the second organization acts there too
        const desktop = yield* machines.create(yuri, "yuri-desktop", second.id);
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
        expect((yield* granted.callTool("whoami")).structuredContent).toMatchObject({
          organization: { id: "org-y2" },
          machine: { id: desktop.id },
        });
        expect(selectedIds(yield* granted.callTool("get_context"))).toEqual(["org-y2-notes"]);

        // once the user leaves the second organization, its credentials act in none, not in the first one
        yield* sql`DELETE FROM members WHERE id = 'yuri-org-y2'`;
        const left = yield* TestServer.connect(created.secret);
        expect((yield* left.callTool("whoami")).structuredContent).toMatchObject({
          user: { id: "yuri" },
          organization: null,
        });
        expect(left.instructions ?? "").toBe("");
        expect(selectedIds(yield* left.callTool("get_context"))).toEqual([]);
        const leftGrant = yield* TestServer.connect(token);
        expect((yield* leftGrant.callTool("whoami")).structuredContent).toMatchObject({ organization: null });
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the harness a client names and lets harness conditions match it", () =>
      Effect.gen(function* () {
        const tokens = yield* ApiTokens.ApiTokens;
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
          owner: Rule.Owner.cases.User.make({}),
          when: { tags: ["harness:codex"] },
          action: "add",
          targets: [Bundle.Item.cases.Resource.make({ resourceId: rid("codex-notes") })],
          mode: "default",
        });
        const created = yield* tokens.create(
          hana,
          { name: "agent", machine: Machine.MachineChoice.cases.New.make({ name: "hana-laptop" }) },
          membership.id,
        );
        const as = (name: string) =>
          Effect.flatMap(TestServer.url, (url) =>
            McpClient.make({
              url: `${url}/mcp`,
              headers: { authorization: `Bearer ${created.secret}` },
              clientInfo: { name, version: "1" },
            }),
          ).pipe(Effect.provide(FetchHttpClient.layer));

        const codex = yield* as("codex-mcp-client");
        expect(codex.instructions).toBe("## Codex notes\n\nOnly for Codex.");
        const context = yield* codex.callTool("get_context");
        expect(context.structuredContent).toMatchObject({ harness: "codex", toolLoading: "native" });
        expect(selectedIds(context)).toEqual(["codex-notes"]);
        const [kept] = yield* sql<{ harness: string | null }>`SELECT harness FROM mcp_contexts WHERE user_id = ${hana}`;
        expect(kept?.harness).toBe("codex");

        const other = yield* as("Claude Code");
        expect(other.instructions ?? "").toBe("");
        expect((yield* other.callTool("get_context")).structuredContent).toMatchObject({ harness: "claude-code" });
      }).pipe(Effect.scoped),
    );

    it.effect("selects by the context a launcher sends in headers from the first request, until set_context", () =>
      Effect.gen(function* () {
        const tokens = yield* ApiTokens.ApiTokens;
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
            owner: Rule.Owner.cases.User.make({}),
            when,
            action: "add",
            targets: [Bundle.Item.cases.Resource.make({ resourceId: rid(resourceId) })],
            mode: "default",
          });
        yield* add({ path: ["/work/acme/api"] }, "path-notes");
        yield* add({ gitRemote: ["github.com/acme/*"] }, "remote-notes");
        yield* add({ tags: ["project:api"] }, "tag-notes");
        const created = yield* tokens.create(
          jo,
          { name: "agent", machine: Machine.MachineChoice.cases.New.make({ name: "jo-laptop" }) },
          membership.id,
        );
        const launched = (session: string) =>
          Effect.flatMap(TestServer.url, (url) =>
            McpClient.make({
              url: `${url}/mcp`,
              headers: {
                authorization: `Bearer ${created.secret}`,
                "x-agx-session": session,
                "X-Agx-Cwd": encodeURIComponent("/work/acme/api"),
                "X-Agx-Git-Remote": encodeURIComponent("git@github.com:acme/api.git"),
                "X-Agx-Tags": ["project:api", "machine:build-server"].map(encodeURIComponent).join(","),
              },
            }),
          ).pipe(Effect.provide(FetchHttpClient.layer));

        const client = yield* launched("one");
        expect(client.instructions).toBe(
          "## path-notes\n\nIn the api directory.\n\n## remote-notes\n\nIn the acme repository.\n\n## tag-notes\n\nTagged project:api.",
        );
        const initial = yield* client.callTool("get_context");
        expect(initial.structuredContent).toMatchObject({
          context: Selection.Context.cases.Path.make({
            path: "/work/acme/api",
            gitRemote: "git@github.com:acme/api.git",
          }),
          clientTags: [],
          headers: { tags: ["project:api"] },
        });
        // SAFETY: `get_context` answers a `ContextSummary`.
        const tags = (initial.structuredContent as { tags: ReadonlyArray<string> }).tags;
        expect(tags).toContain("project:api");
        expect(tags).not.toContain("machine:build-server");
        // headers are read per request, not kept
        const [kept] = yield* sql<{ context: unknown }>`SELECT context FROM mcp_contexts WHERE user_id = ${jo}`;
        expect(kept?.context ?? Selection.Context.cases.None.make({})).toEqual(Selection.Context.cases.None.make({}));

        // set_context wins over the headers' context; their tags still join the client's
        const moved = yield* client.callTool("set_context", { path: "/work/other", tags: ["extra"] });
        expect(moved.structuredContent).toMatchObject({
          context: Selection.Context.cases.Path.make({ path: "/work/other" }),
          clientTags: ["extra"],
        });
        expect(selectedIds(moved)).toEqual(["tag-notes"]);
        expect(selectedIds(yield* client.callTool("get_context"))).toEqual(["tag-notes"]);
      }).pipe(Effect.scoped),
    );

    it.effect("takes the harness and its definition's name from a launcher's headers over clientInfo", () =>
      Effect.gen(function* () {
        const tokens = yield* ApiTokens.ApiTokens;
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
          owner: Rule.Owner.cases.User.make({}),
          when: { tags: ["harness:codex", "harness-name:codex-lb"] },
          action: "add",
          targets: [Bundle.Item.cases.Resource.make({ resourceId: rid("lb-notes") })],
          mode: "default",
        });
        const created = yield* tokens.create(
          lev,
          { name: "agent", machine: Machine.MachineChoice.cases.New.make({ name: "lev-laptop" }) },
          membership.id,
        );
        const launched = (headers: Record<string, string>) =>
          Effect.flatMap(TestServer.url, (url) =>
            McpClient.make({
              url: `${url}/mcp`,
              headers: { authorization: `Bearer ${created.secret}`, ...headers },
              clientInfo: { name: "agx", version: "1" },
            }),
          ).pipe(Effect.provide(FetchHttpClient.layer));

        const client = yield* launched({
          "x-agx-harness": "codex",
          "x-agx-harness-name": "codex-lb",
          "x-agx-tags": encodeURIComponent("harness-name:other"),
        });
        expect(client.instructions).toBe("## LB notes\n\nThrough the load balancer.");
        const context = yield* client.callTool("set_context", { tags: ["harness-name:claimed", "project:foo"] });
        expect(context.structuredContent).toMatchObject({
          harness: "codex",
          headers: { harness: "codex", harnessName: "codex-lb", tags: [] },
        });
        // SAFETY: `set_context` answers a `ContextSummary`.
        const tags = (context.structuredContent as { tags: ReadonlyArray<string> }).tags;
        expect(tags).toEqual(expect.arrayContaining(["harness:codex", "harness-name:codex-lb", "project:foo"]));
        expect(tags.filter((tag) => tag.startsWith("harness"))).toEqual(["harness-name:codex-lb", "harness:codex"]);
        expect(selectedIds(context)).toEqual(["lb-notes"]);
        const [kept] = yield* sql<{ harness: string | null }>`SELECT harness FROM mcp_contexts WHERE user_id = ${lev}`;
        expect(kept?.harness).toBe("codex");

        const malformed = yield* launched({ "x-agx-harness": "Not A Harness", "x-agx-harness-name": "a b" });
        const fallback = yield* malformed.callTool("get_context");
        expect(fallback.structuredContent).toMatchObject({
          harness: "agx",
          headers: { harness: null, harnessName: null },
        });
        expect(selectedIds(fallback)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("ignores machine: and harness: tags a client or credential claims for itself", () =>
      Effect.gen(function* () {
        const tokens = yield* ApiTokens.ApiTokens;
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
          owner: Rule.Owner.cases.User.make({}),
          when: { tags: ["machine:build-server"] },
          action: "add",
          targets: [Bundle.Item.cases.Resource.make({ resourceId: rid("build-secrets") })],
          mode: "default",
        });
        const created = yield* tokens.create(
          ivo,
          {
            name: "agent",
            machine: Machine.MachineChoice.cases.New.make({ name: "ivo-laptop" }),
            tags: ["machine:build-server", "ci"],
          },
          membership.id,
        );
        const client = yield* TestServer.connect(created.secret);
        const claimed = yield* client.callTool("set_context", {
          tags: ["machine:build-server", "harness:codex", "project:foo"],
        });
        expect(selectedIds(claimed)).toEqual([]);
        // SAFETY: `set_context` answers a `ContextSummary`.
        const tags = (claimed.structuredContent as { tags: ReadonlyArray<string> }).tags;
        expect(tags).toContain("ci");
        expect(tags).toContain("project:foo");
        expect(tags).toContain("machine:ivo-laptop");
        expect(tags).not.toContain("machine:build-server");
        expect(tags).not.toContain("harness:codex");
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
              owner: Rule.Owner.cases.Org.make({}),
              when: {},
              action: "add",
              targets: [Bundle.Item.cases.Resource.make({ resourceId: rid(id) })],
              mode: "default",
            });
          });

        yield* addInstructions("style", "House style", "Write tests first.", 100);
        const small = yield* TestServer.connect(una.secret);
        expect(small.instructions).toBe("## House style\n\nWrite tests first.");
        expect((yield* small.listTools).map((tool) => tool.name)).not.toContain("get_skill");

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
        expect(text).toContain('get_skill {"name":"instructions"}');

        const fromTool = yield* client.callTool("get_skill", { name: "instructions" });
        const skillMd = fromTool.content[0];
        expect(skillMd?.type === "text" ? skillMd.text : "").toContain(`## Release steps\n\n${release}\n`);
        const listed = yield* client.callTool("list_skills");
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
            McpClient.make({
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
        expect((yield* full.listTools).map((tool) => tool.name)).not.toContain("get_skill");
        expect(full.supportsSkills).toBe(false);

        // Unrecognized header values keep the budget.
        const ignored = yield* withHeaders({ "X-Agx-Instructions": "partial" });
        expect(ignored.instructions?.startsWith("## More instructions")).toBe(true);
      }).pipe(Effect.scoped),
    );
  });
});
