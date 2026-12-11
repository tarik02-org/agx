import * as HubApi from "@agx-hub/domain/HubApi";
import * as Credential from "@agx-hub/domain/Credential";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as SecretRequest from "@agx-hub/domain/SecretRequest";
import * as Skill from "@agx-hub/domain/Skill";
import * as Session from "@agx-hub/domain/Session";
import type * as McpClient from "@agx-hub/mcp/McpClient";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Configuration from "../src/Configuration.ts";
import * as Clients from "../src/Clients.ts";
import * as Organizations from "../src/Organizations.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestServer from "./TestServer.ts";

/** A harness connecting to agx hub's `/mcp` with an API token. */
/** The API as `userId`, signed in with a browser session. */
const webAs = (userId: Session.UserId) =>
  Effect.gen(function* () {
    const cookie = yield* TestServer.signIn(userId);
    return yield* HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    });
  });

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? String(block["text"]) : "")).join("\n");

/** The structured content of a management tool's answer, as an object. */
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));
const structured = (result: McpSchema.CallToolResult): { readonly [key: string]: Schema.Json } =>
  isJsonObject(result.structuredContent) ? result.structuredContent : {};

const callError = (client: McpClient.McpClient["Service"], tool: string, args: McpSchema.ToolArguments) =>
  client.callTool(tool, args).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

const SecretUrl = Schema.Struct({ link: Schema.String });

const Explained = Schema.Struct({ selected: Schema.Array(Schema.Struct({ id: Schema.String })) });

/** The IDs hub_explain says are on at `path`. */
const selectedAt = (client: McpClient.McpClient["Service"], path: string) =>
  client.callTool("hub_explain", { path }).pipe(
    Effect.flatMap((result) => Schema.decodeUnknownEffect(Explained)(structured(result))),
    Effect.map((explained) => explained.selected.map(({ id }) => id)),
  );

const memberOf = (userId: Session.UserId) =>
  Effect.flatMap(Organizations.Organizations, (organizations) =>
    organizations.membership(userId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.orDie,
      Effect.map((membership): MemberAccess.Member => ({ userId, membership })),
    ),
  );

/** An instructions spec as a harness sends it; a spec holds only JSON, so its type and encoding are the same. */
const instructions = (content: string) => Resource.ResourceSpec.cases.Instructions.make({ content, order: 500 });

describe("agx hub's management tools", () => {
  it.layer(TestServer.layer.pipe(Layer.provideMerge(FakeUpstreams.layer)))((it) => {
    it.effect("are listed only for credentials with the manage permission", () =>
      Effect.gen(function* () {
        const org = { id: "org-perm", name: "Perm", role: "member" as const };
        const reader = yield* TestServer.harness("perm-reader", { organization: org, manage: false });
        const manager = yield* TestServer.harness("perm-manager", { organization: org, manage: true });

        const readTools = (yield* (yield* TestServer.connect(reader.secret)).listTools).map((tool) => tool.name);
        expect(readTools).toEqual([
          "hub_whoami",
          "hub_get_context",
          "hub_set_context",
          "hub_call_start",
          "hub_call_status",
          "hub_call_wait",
          "hub_call_list",
          "hub_call_watch",
        ]);
        const whoami = yield* (yield* TestServer.connect(reader.secret)).callTool("hub_whoami");
        expect(structured(whoami)).toMatchObject({ client: { manage: false } });

        const client = yield* TestServer.connect(manager.secret);
        const tools = yield* client.listTools;
        expect(tools.map((tool) => tool.name)).toEqual([
          "hub_whoami",
          "hub_get_context",
          "hub_set_context",
          "hub_call_start",
          "hub_call_status",
          "hub_call_wait",
          "hub_call_list",
          "hub_call_watch",
          "hub_list",
          "hub_get",
          "hub_apply",
          "hub_add_mcp_server",
          "hub_connect",
          "hub_import_skills",
          "hub_edit_skill",
          "hub_explain",
        ]);
        expect(tools.find((tool) => tool.name === "hub_apply")?.annotations).toMatchObject({
          destructiveHint: true,
        });
        expect(tools.find((tool) => tool.name === "hub_list")?.annotations).toMatchObject({ readOnlyHint: true });
        expect(client.instructions).toContain("hub_apply");
        expect((yield* client.callTool("hub_whoami")).structuredContent).toMatchObject({ client: { manage: true } });
      }).pipe(Effect.scoped),
    );

    it.effect("are listed for an OAuth grant only when its client may manage", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const clients = yield* Clients.Clients;
        const org = { id: "org-scope", name: "Scope", role: "member" as const };
        const userId = yield* TestServer.seedUser("scope-user", { organization: org });
        const organizationId = Session.OrganizationId.make(org.id);
        const desktop = yield* clients.create(userId, { name: "scope-desktop" }, organizationId);
        const managing = yield* clients.create(userId, { name: "scope-manager", manage: true }, organizationId);
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('cs', 'scoped', '[]'::jsonb)`;
        // What Better Auth stores for a grant consented for a client (see `Auth`, `HarnessAuth`).
        const grant = Effect.fn("grant")(function* (id: string, token: string, clientId: string) {
          const stored = Base64Url.encode(
            yield* Digest.Digest.use((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(token))).pipe(
              Effect.provide(Digest.layerWebCrypto),
            ),
          );
          yield* sql`
            INSERT INTO oauth_access_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
            VALUES (${id}, ${stored}, 'scoped', ${userId}, ${clientId}, '["openid"]'::jsonb, now(), now() + interval '1 hour')
          `;
        });
        yield* grant("g-read", "read-grant", desktop.id);
        yield* grant("g-manage", "manage-grant", managing.id);

        const read = yield* TestServer.connect("read-grant");
        expect((yield* read.listTools).map((tool) => tool.name)).toEqual([
          "hub_whoami",
          "hub_get_context",
          "hub_set_context",
          "hub_call_start",
          "hub_call_status",
          "hub_call_wait",
          "hub_call_list",
          "hub_call_watch",
        ]);
        const manage = yield* TestServer.connect("manage-grant");
        expect((yield* manage.listTools).map((tool) => tool.name)).toContain("hub_apply");
        expect((yield* manage.callTool("hub_whoami")).structuredContent).toMatchObject({ client: { manage: true } });
      }).pipe(Effect.scoped),
    );

    it.effect("let members change their own resources and owners and admins the organization's", () =>
      Effect.gen(function* () {
        const org = { id: "org-roles", name: "Roles", role: "member" as const };
        const member = yield* TestServer.harness("roles-member", { organization: org, manage: true });
        const other = yield* TestServer.harness("roles-other", { organization: org, manage: true });
        const admin = yield* TestServer.harness("roles-admin", {
          organization: { ...org, role: "admin" },
          manage: true,
        });
        const asMember = yield* TestServer.connect(member.secret);
        const asOther = yield* TestServer.connect(other.secret);
        const asAdmin = yield* TestServer.connect(admin.secret);

        // A member's resource is personal, on for them, and nobody else's to see or change.
        const created = yield* asMember.callTool("hub_apply", {
          changes: [{ op: "create_resource", id: "notes", name: "Notes", spec: instructions("Be brief.") }],
        });
        expect(structured(created)["applied"]).toEqual([
          expect.objectContaining({ op: "create_resource", id: "notes", owner: "me" }),
        ]);
        const own = yield* asMember.callTool("hub_get", { id: "notes" });
        expect(structured(own)).toMatchObject({ item: { on_here: true, resource: { owner_id: member.userId } } });
        expect(yield* callError(asOther, "hub_get", { id: "notes" })).toContain("no resource notes");
        expect(
          yield* callError(asOther, "hub_apply", { changes: [{ op: "label", id: "notes", add: ["x"] }] }),
        ).toContain("no resource notes");

        // Members do not add the organization's resources or share theirs with everyone.
        expect(
          yield* callError(asMember, "hub_apply", {
            changes: [
              { op: "create_resource", id: "org-notes", name: "Org", spec: instructions("x"), organization: true },
            ],
          }),
        ).toContain("Members add resources for themselves");
        expect(
          yield* callError(asMember, "hub_apply", { changes: [{ op: "share", id: "notes", with: "org" }] }),
        ).toContain("Only owners and admins share");
        expect(
          yield* callError(asMember, "hub_apply", {
            changes: [{ op: "create_bundle", id: "base", name: "Base", items: [{ resource: "notes" }] }],
          }),
        ).toContain("Only owners and admins create organization bundles");

        // An admin shares the member's resource with everyone; then only owners and admins change it.
        const shared = yield* asAdmin.callTool("hub_apply", {
          changes: [{ op: "share", id: "notes", with: "org", mode: "default" }],
        });
        expect(structured(shared)["applied"]).toEqual([expect.objectContaining({ owner: "organization" })]);
        expect(
          yield* callError(asMember, "hub_apply", { changes: [{ op: "label", id: "notes", add: ["mine"] }] }),
        ).toContain("Only owners and admins change the organization's resources");
        const labeled = yield* asAdmin.callTool("hub_apply", {
          changes: [{ op: "label", id: "notes", add: ["team"] }],
        });
        expect(structured(labeled)["applied"]).toEqual([expect.objectContaining({ labels: ["team"] })]);
        const listed = yield* asOther.callTool("hub_list", { label: "team" });
        expect(structured(listed)).toMatchObject({ total: 1, items: [{ id: "notes", on_here: true }] });
      }).pipe(Effect.scoped),
    );

    it.effect("keep a member's personal skill source from other members, read or named by a resource", () =>
      Effect.gen(function* () {
        const org = { id: "org-private-skills", name: "Private skills", role: "member" as const };
        const owner = yield* TestServer.harness("ps-owner", { organization: org, manage: true });
        const thief = yield* TestServer.harness("ps-thief", { organization: org, manage: true });
        const written = yield* (yield* webAs(owner.userId)).skills.createSkill({
          payload: {
            target: Skill.LocalTarget.cases.New.make({ id: Skill.SkillSourceId.make("diary"), name: "Diary" }),
            name: "secrets",
            message: "Create secrets",
            files: [
              {
                path: "SKILL.md",
                executable: false,
                content: Skill.FileContent.cases.Text.make({
                  text: "---\nname: secrets\ndescription: Private notes\n---\n\nThe launch code is 1234.\n",
                }),
              },
            ],
          },
        });
        expect(written.sourceId).toBe("diary");

        const asThief = yield* TestServer.connect(thief.secret);
        expect(yield* callError(asThief, "hub_get", { kind: "skill_source", id: "diary" })).toContain("diary");
        const skillError = yield* callError(asThief, "hub_get", { kind: "skill", id: "diary/secrets" });
        expect(skillError).not.toContain("1234");
        expect(skillError).toContain("diary");

        const stolen = Resource.ResourceSpec.cases.Skill.make({
          sourceId: "diary",
          skillName: "secrets",
          servedName: "stolen",
        });
        expect(
          yield* callError(asThief, "hub_apply", {
            changes: [{ op: "create_resource", id: "stolen", name: "Stolen", spec: stolen }],
          }),
        ).toContain("no skill source diary you can use");
        const web = yield* webAs(thief.userId);
        const created = yield* web.resources
          .create({
            payload: {
              id: Resource.ResourceId.make("stolen"),
              name: "Stolen",
              description: "",
              spec: stolen,
              personal: true,
            },
          })
          .pipe(Effect.flip);
        expect(created._tag).toBe("Forbidden");
        const own = yield* web.skills.createSkill({
          payload: {
            target: Skill.LocalTarget.cases.New.make({ id: Skill.SkillSourceId.make("scratch"), name: "Scratch" }),
            name: "scribble",
            message: "Create scribble",
            files: [
              {
                path: "SKILL.md",
                executable: false,
                content: Skill.FileContent.cases.Text.make({ text: "---\nname: scribble\ndescription: Mine\n---\n" }),
              },
            ],
          },
        });
        const repointed = yield* web.resources
          .update({
            params: { resourceId: own.resourceId },
            payload: { name: "Scribble", description: "", spec: stolen },
          })
          .pipe(Effect.flip);
        expect(repointed._tag).toBe("Forbidden");
      }).pipe(Effect.scoped),
    );

    it.effect("apply a batch atomically, against the revision the caller read", () =>
      Effect.gen(function* () {
        const org = { id: "org-batch", name: "Batch", role: "owner" as const };
        const owner = yield* TestServer.harness("batch-owner", { organization: org, manage: true });
        const client = yield* TestServer.connect(owner.secret);
        const configuration = yield* Configuration.Configuration;
        const member = yield* memberOf(owner.userId);

        const first = structured(yield* client.callTool("hub_list", {}));
        const revision = Number(first["revision"]);

        // The second change fails, so the first is rolled back with it.
        const failed = yield* callError(client, "hub_apply", {
          expected_revision: revision,
          changes: [
            { op: "create_resource", id: "one", name: "One", spec: instructions("1") },
            { op: "label", id: "missing", add: ["x"] },
          ],
        });
        expect(failed).toContain("Change 2 (label missing) failed, so nothing was applied");
        expect((yield* configuration.visibleResources(member)).map((resource) => resource.id)).toEqual([]);
        expect(structured(yield* client.callTool("hub_list", {}))["revision"]).toBe(revision);

        // Someone changes agx hub in the web app meanwhile: the stale batch is refused.
        yield* configuration.createResourceAs(member, {
          id: Resource.ResourceId.make("web-made"),
          name: "Web",
          description: "",
          spec: Resource.ResourceSpec.cases.Instructions.make({ content: "w", order: 500 }),
          personal: true,
        });
        const stale = yield* callError(client, "hub_apply", {
          expected_revision: revision,
          changes: [{ op: "create_resource", id: "two", name: "Two", spec: instructions("2") }],
        });
        expect(stale).toContain(`changed since revision ${String(revision)}`);
        expect((yield* configuration.visibleResources(member)).map((resource) => resource.id)).toEqual(["web-made"]);

        const current = Number(structured(yield* client.callTool("hub_list", {}))["revision"]);
        const applied = structured(
          yield* client.callTool("hub_apply", {
            expected_revision: current,
            changes: [
              { op: "create_resource", id: "two", name: "Two", spec: instructions("2"), enable: "none" },
              { op: "enable", target: { resource: "two" }, when: { signals: "client:this" } },
            ],
          }),
        );
        expect(applied["revision"]).not.toBe(current);
        expect(applied["applied"]).toEqual([
          expect.objectContaining({ op: "create_resource", id: "two", rule: null }),
          expect.objectContaining({ op: "enable", owner: "me", when: "client:batch-owner-laptop" }),
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("ask before destructive changes, through an elicitation or the approvals page", () =>
      Effect.gen(function* () {
        const org = { id: "org-ask", name: "Ask", role: "owner" as const };
        const owner = yield* TestServer.harness("ask-owner", { organization: org, manage: true });
        const plain = yield* TestServer.connect(owner.secret);
        yield* plain.callTool("hub_apply", {
          changes: [{ op: "create_resource", id: "gone", name: "Gone", spec: instructions("x") }],
        });
        const remove = { changes: [{ op: "delete_resource", id: "gone" }] };

        const held = yield* plain.callTool("hub_apply", remove);
        expect(structured(held)).toMatchObject({
          status: "pending_approval",
          server: "@agx-hub",
          tool: "hub_apply",
        });
        expect(String(structured(held)["approval_url"])).toMatch(/^http:\/\/localhost:4380\/approvals\?id=apv_/);

        const asked = yield* Ref.make<ReadonlyArray<string>>([]);
        const eliciting = yield* TestServer.connect(owner.secret, {
          elicitation: (request) =>
            Effect.as(
              Ref.update(asked, (all) => [...all, request.message]),
              {
                action: "accept" as const,
                content: { approve: true },
              },
            ),
        });
        const deleted = yield* eliciting.callTool("hub_apply", remove);
        expect(structured(deleted)["applied"]).toEqual([{ op: "delete_resource", id: "gone" }]);
        expect(yield* Ref.get(asked)).toEqual([
          expect.stringContaining("make these changes in agx hub?\n\n- delete resource gone"),
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("add a server, answer its sign-in link and never take or echo a secret", () =>
      Effect.gen(function* () {
        const url = yield* FakeUpstreams.Origin;
        const org = { id: "org-add", name: "Add", role: "member" as const };
        const member = yield* TestServer.harness("add-member", { organization: org, manage: true });
        const client = yield* TestServer.connect(member.secret);

        const added = structured(
          yield* client.callTool("hub_add_mcp_server", { url: `${url}/up/secure/mcp`, name: "Secure" }),
        );
        expect(added).toMatchObject({ id: "secure", enabled: "me" });
        expect(String(added["link"])).toMatch(new RegExp(`^${url}/as/authorize\\?`));
        expect(String(added["next_step"])).toContain("Open this link to sign in to Secure");

        const tools = yield* client.listTools;
        expect(tools.some((tool) => tool.name.startsWith("secure__"))).toBe(false);
        const context = structured(yield* client.callTool("hub_get_context"));
        expect(context["servers"]).toEqual([expect.objectContaining({ id: "secure", status: "needs_connection" })]);

        // A server that does not answer is not added.
        const unreachable = yield* callError(client, "hub_add_mcp_server", { url: "http://127.0.0.1:1/mcp" });
        expect(unreachable).toContain("does not answer");

        // No management tool takes a secret: an extra token argument is not part of any schema.
        for (const tool of yield* client.listTools) {
          expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(tool.inputSchema)).not.toMatch(
            /"(token|secret|password|headers)"/,
          );
        }
      }).pipe(Effect.scoped),
    );

    it.effect("hand out a one-time link to paste a token, bound to the user and server", () =>
      Effect.gen(function* () {
        const url = yield* FakeUpstreams.Origin;
        const org = { id: "org-paste", name: "Paste", role: "member" as const };
        const alice = yield* TestServer.harness("paste-alice", { organization: org, manage: true });
        const bob = yield* TestServer.harness("paste-bob", { organization: org, manage: true });
        const client = yield* TestServer.connect(alice.secret);

        const added = structured(
          yield* client.callTool("hub_add_mcp_server", { url: `${url}/up/token-only/mcp`, name: "Keyed" }),
        );
        expect(added["sign_in"]).toBe("token");
        const { link } = yield* Schema.decodeUnknownEffect(SecretUrl)(added);
        expect(link).toMatch(/^http:\/\/localhost:4380\/secrets\/sec_/);
        const requestId = SecretRequest.SecretRequestId.make(link.split("/").pop() ?? "");

        // Another user cannot open it.
        const asBob = yield* webAs(bob.userId);
        expect((yield* asBob.secretRequests.get({ params: { requestId } }).pipe(Effect.flip))._tag).toBe(
          "SecretRequestNotFound",
        );
        expect(
          (yield* asBob.secretRequests
            .submit({
              params: { requestId },
              payload: Credential.PersonalSecretInput.cases.Bearer.make({ token: "b" }),
            })
            .pipe(Effect.flip))._tag,
        ).toBe("SecretRequestNotFound");

        const asAlice = yield* webAs(alice.userId);
        const request = yield* asAlice.secretRequests.get({ params: { requestId } });
        expect(request).toMatchObject({ resourceId: "keyed", serverName: "Keyed", kind: "bearer", status: "open" });
        const connection = yield* asAlice.secretRequests.submit({
          params: { requestId },
          payload: Credential.PersonalSecretInput.cases.Bearer.make({ token: "very-secret-token" }),
        });
        expect(connection).toMatchObject({
          resourceId: "keyed",
          connections: [{ name: "default", status: "connected", method: "bearer" }],
        });
        expect(
          (yield* asAlice.secretRequests
            .submit({
              params: { requestId },
              payload: Credential.PersonalSecretInput.cases.Bearer.make({ token: "x" }),
            })
            .pipe(Effect.flip))._tag,
        ).toBe("SecretRequestClosed");

        // The connection is Alice's alone, and no tool answers the token.
        const status = yield* client.callTool("hub_get", { kind: "connection", id: "keyed" });
        expect(structured(status)).toMatchObject({
          item: { connections: [{ name: "default", status: "connected", method: "bearer" }] },
        });
        const bobs = structured(
          yield* (yield* TestServer.connect(bob.secret)).callTool("hub_list", { kind: "connection" }),
        );
        expect(bobs["items"]).toEqual([]);
        for (const answer of [
          status,
          yield* client.callTool("hub_list", { kind: "connection" }),
          yield* client.callTool("hub_list", { kind: "credential" }),
          yield* client.callTool("hub_get", { id: "keyed" }),
        ]) {
          expect(textOf(answer)).not.toContain("very-secret-token");
        }
        const connected = yield* client.callTool("hub_connect", { resource_id: "keyed" });
        expect(structured(connected)).toMatchObject({ status: "connected" });
      }).pipe(Effect.scoped),
    );

    it.effect("offer a sign-in as a URL-mode elicitation to harnesses that take one", () =>
      Effect.gen(function* () {
        const url = yield* FakeUpstreams.Origin;
        const org = { id: "org-url", name: "Url", role: "member" as const };
        const member = yield* TestServer.harness("url-member", { organization: org, manage: true });
        yield* (yield* TestServer.connect(member.secret)).callTool("hub_add_mcp_server", {
          url: `${url}/up/token-only/mcp`,
          name: "Keyed",
        });
        const offered = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
        const client = yield* TestServer.connect(member.secret, {
          elicitUrl: true,
          elicitation: (request) =>
            Effect.as(
              Ref.update(offered, (all) => [...all, request.url]),
              { action: "accept" as const },
            ),
        });
        const result = structured(yield* client.callTool("hub_connect", { resource_id: "keyed" }));
        const [shown] = yield* Ref.get(offered);
        expect(shown).toMatch(/^http:\/\/localhost:4380\/secrets\/sec_/);
        expect(result).toMatchObject({ status: "not_connected" });
        expect(String(result["message"])).toContain("Not connected yet");
      }).pipe(Effect.scoped),
    );

    it.effect(
      "tell connected harnesses to list again after a change",
      () =>
        Effect.gen(function* () {
          const org = { id: "org-notify", name: "Notify", role: "member" as const };
          const member = yield* TestServer.harness("notify-member", { organization: org, manage: true });
          const received = yield* Queue.unbounded<McpClient.Notification>();
          const listener = yield* TestServer.connect(member.secret, {
            onNotification: (notification) => Queue.offer(received, notification),
          });
          const changer = yield* TestServer.connect(member.secret);
          // A listen stream opens a little after connecting: change until the listener hears about it.
          let n = 0;
          for (;;) {
            n += 1;
            yield* changer.callTool("hub_apply", {
              changes: [
                {
                  op: "create_resource",
                  id: `standup-${n}`,
                  name: "Standup",
                  spec: Resource.ResourceSpec.cases.Prompt.make({
                    arguments: [],
                    template: "What did you do yesterday?",
                  }),
                },
              ],
            });
            yield* Effect.sleep("100 millis");
            const heard = yield* Queue.clear(received);
            if (
              heard.some(
                (notification) => Predicate.isTagged(notification, "ListChanged") && notification.list === "prompts",
              )
            ) {
              break;
            }
          }
          expect((yield* listener.listPrompts).map((prompt) => prompt.name)).toContain(`standup-${n}`);
        }).pipe(Effect.scoped, TestClock.withLive),
      30_000,
    );

    it.effect("make rules with conditions: paths on every client unless one is named, signals, harnesses, here", () =>
      Effect.gen(function* () {
        const org = { id: "org-paths", name: "Paths", role: "member" as const };
        const member = yield* TestServer.harness("paths-member", { organization: org, manage: true });
        const desk = yield* TestServer.createToken(
          member.userId,
          { name: "desk", client: Client.ClientChoice.cases.New.make({ name: "desk" }), manage: true },
          // SAFETY: the organization was seeded with this ID.
          org.id as Session.OrganizationId,
        );
        const laptop = yield* TestServer.connect(member.secret);
        const onDesk = yield* TestServer.connect(desk.secret);
        yield* laptop.callTool("hub_apply", {
          changes: [
            { op: "create_resource", id: "everywhere", name: "Everywhere", spec: instructions("a"), enable: "none" },
            { op: "create_resource", id: "here", name: "Here", spec: instructions("b"), enable: "none" },
            { op: "enable", target: { resource: "everywhere" }, when: { path: "/home/u/work/acme" } },
            {
              op: "enable",
              target: { resource: "here" },
              when: { path: ["/home/u/work/acme"], signals: "client:this" },
            },
          ],
        });
        expect(yield* selectedAt(laptop, "/home/u/work/acme/api")).toEqual(["everywhere", "here"]);
        expect(yield* selectedAt(onDesk, "/home/u/work/acme/api")).toEqual(["everywhere"]);

        // A client by name is its client: signal, a plain signal a client signal; this connection's context is here.
        yield* laptop.callTool("hub_set_context", { git_remote: "git@github.com:acme/api.git" });
        yield* laptop.callTool("hub_apply", {
          changes: [
            { op: "enable", target: { resource: "here" }, when: { path: "/srv", signals: ["server", "client:desk"] } },
            { op: "update_client", client: "this", signals: ["work"] },
            {
              op: "enable",
              target: { resource: "everywhere" },
              when: { signals: ["work", "harness:opencode", "harness:codex"] },
            },
            { op: "disable", target: { resource: "everywhere" }, when: "here" },
          ],
        });
        const sql = yield* SqlClient.SqlClient;
        const rules = yield* sql<{ conditions: unknown }>`
          SELECT conditions FROM rules WHERE organization_id = 'org-paths' ORDER BY seq
        `;
        expect(rules.map((row) => row.conditions)).toEqual([
          { path: ["/home/u/work/acme"] },
          { path: ["/home/u/work/acme"], signals: ["client:paths-member-laptop"] },
          { path: ["/srv"], signals: ["client:desk", "server"] },
          { signals: ["harness:codex", "harness:opencode", "work"] },
          { gitRemote: ["github.com/acme/api"] },
        ]);
        const listed = structured(yield* laptop.callTool("hub_list", { kind: "client" }));
        expect(listed["items"]).toEqual([
          { id: desk.token.client.id, name: "desk", signals: [], this: false },
          expect.objectContaining({ id: member.clientId, signals: ["work"], this: true }),
        ]);
        expect(
          yield* callError(laptop, "hub_apply", {
            changes: [{ op: "enable", target: { resource: "here" }, when: { signals: "Not a signal!" } }],
          }),
        ).toContain("Not a signal! is no context signal");
      }).pipe(Effect.scoped),
    );

    it.effect("add a server that does not answer the probe in time, with a warning", () =>
      Effect.gen(function* () {
        const url = yield* FakeUpstreams.Origin;
        const member = yield* TestServer.harness("slow-member", {
          organization: { id: "org-slow", name: "Slow", role: "member" },
          manage: true,
        });
        const client = yield* TestServer.connect(member.secret);
        const adding = yield* Effect.forkChild(
          client.callTool("hub_add_mcp_server", { url: `${url}/up/silent/mcp`, name: "Slow" }),
        );
        yield* Deferred.await(yield* FakeUpstreams.SilentReached);
        yield* TestClock.adjust("30 seconds");
        const added = structured(yield* Fiber.join(adding));
        expect(added).toMatchObject({ id: "slow", sign_in: "none" });
        expect(String(added["warning"])).toContain("no answer within 30 seconds");
      }).pipe(Effect.scoped),
    );

    it.effect("explain why a resource is on or off", () =>
      Effect.gen(function* () {
        const org = { id: "org-why", name: "Why", role: "member" as const };
        const member = yield* TestServer.harness("why-member", { organization: org, manage: true });
        const client = yield* TestServer.connect(member.secret);
        yield* client.callTool("hub_apply", {
          changes: [
            { op: "create_resource", id: "on", name: "On", spec: instructions("on") },
            { op: "create_resource", id: "off", name: "Off", spec: instructions("off"), enable: "none" },
            { op: "disable", target: { resource: "on" }, when: { signals: "client:this" } },
          ],
        });
        const on = structured(yield* client.callTool("hub_explain", { resource_id: "on" }));
        expect(on).toMatchObject({ resource: { id: "on", on: false } });
        const why = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ resource: Schema.Struct({ why: Schema.Array(Schema.String) }) }),
        )(on);
        expect(why.resource.why).toEqual([
          expect.stringMatching(/^".*" \(me\): add -> included$/),
          expect.stringMatching(/^".*" \(me when client:why-member-laptop\): remove -> removed$/),
        ]);
        const off = structured(yield* client.callTool("hub_explain", { resource_id: "off" }));
        expect(off).toMatchObject({ resource: { on: false, why: [expect.stringContaining("No rule turns it on")] } });

        // Enabling where it was disabled drops the removal rather than stacking an addition on it.
        yield* client.callTool("hub_apply", {
          changes: [{ op: "enable", target: { resource: "on" }, when: { signals: "client:this" } }],
        });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ count: string }>`
          SELECT count(*)::text AS count FROM rule_targets t JOIN rules r ON r.id = t.rule_id
          WHERE t.organization_id = 'org-why' AND t.resource_id = 'on'
        `;
        expect(rows[0]?.count).toBe("2");
        expect(structured(yield* client.callTool("hub_explain", { resource_id: "on" }))).toMatchObject({
          resource: { on: true },
        });
      }).pipe(Effect.scoped),
    );
  });
});
