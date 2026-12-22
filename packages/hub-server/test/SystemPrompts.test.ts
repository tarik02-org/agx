import * as Bundle from "@agx-hub/domain/Bundle";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { CapturedPromptStore } from "../src/CapturedPromptStore.ts";
import * as Configuration from "../src/Configuration.ts";
import { perOrganization } from "../src/SystemPromptsLive.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

const edit = (fields: Partial<SystemPrompt.Spec>) =>
  Resource.ResourceSpec.cases.SystemPrompt.make({
    target: "base",
    mode: "append",
    content: "",
    patch: [],
    order: SystemPrompt.defaultOrder,
    onMiss: "warn",
    ...fields,
  });

/** A session to `/mcp` launched by agx for `harness`, as a launcher (`launcher`) or as the harness itself. */
const session = (secret: string, harness: string, launcher: boolean) =>
  Effect.flatMap(TestServer.url, (url) => {
    const base = { authorization: `Bearer ${secret}`, "x-agx-harness": harness };
    const headers = launcher ? { ...base, [SystemPrompt.launcherHeader]: "1" } : base;
    return TestServer.mcpClient({ url: `${url}/mcp`, headers });
  }).pipe(Effect.provide(FetchHttpClient.layer));

const decodeServed = Schema.decodeUnknownEffect(Schema.fromJsonString(SystemPrompt.Served));

const servedEdits = (client: Effect.Success<ReturnType<typeof session>>) =>
  Effect.gen(function* () {
    const [contents] = yield* client.readResource(SystemPrompt.servedUri);
    expect(contents?.mimeType).toBe("application/json");
    return (yield* decodeServed(contents?.text)).edits;
  });

const clientAs = (userId: Session.UserId) =>
  Effect.flatMap(TestServer.signIn(userId), (cookie) =>
    HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    }),
  );

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
  );

const sha256 = (text: string) =>
  Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode(text))).pipe(
    Effect.provide(Digest.layerWebCrypto),
  );

const toolText = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

describe("system prompt edits", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("serves agx launchers the edits their rules select, and harnesses neither resource nor tool", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const owner = yield* TestServer.harness("sp-owner", {
          organization: { id: "org-sp-serve", name: "Serve", role: "owner" },
        });
        const organizationId = owner.membership.id;
        yield* TestServer.createResource(
          organizationId,
          {
            id: rid("codex-tone"),
            name: "Codex tone",
            description: "",
            spec: edit({
              mode: "patch",
              patch: [{ op: "remove_section", heading: "## Personality" }],
              order: 100,
              onMiss: "skip",
            }),
          },
          null,
        );
        yield* TestServer.createResource(
          organizationId,
          {
            id: rid("claude-tone"),
            name: "Claude tone",
            description: "",
            spec: edit({ target: "host", mode: "prepend", content: "Answer in English." }),
          },
          null,
        );
        for (const [harness, resourceId] of [
          ["codex", "codex-tone"],
          ["claude-code", "claude-tone"],
        ] as const) {
          yield* configuration.createRule(owner.membership, owner.userId, {
            name: `Edits for ${harness}`,
            owner: Rule.Owner.cases.Org.make({}),
            when: { signals: [`harness:${harness}`] },
            on: [Bundle.Item.cases.Resource.make({ resourceId: rid(resourceId) })],
            mode: "default",
          });
        }

        const codex = yield* session(owner.secret, "codex", true);
        expect((yield* codex.listResources).filter((resource) => resource.uri === SystemPrompt.servedUri)).toEqual([
          expect.objectContaining({ uri: SystemPrompt.servedUri, mimeType: "application/json" }),
        ]);
        expect(yield* servedEdits(codex)).toEqual([
          {
            id: "codex-tone",
            name: "Codex tone",
            target: "base",
            mode: "patch",
            text: "",
            patch: [{ op: "remove_section", heading: "## Personality" }],
            order: 100,
            on_miss: "skip",
          },
        ]);
        expect((yield* codex.listTools).map((tool) => tool.name)).toContain(SystemPrompt.putToolName);

        const claude = yield* session(owner.secret, "claude-code", true);
        expect(yield* servedEdits(claude)).toEqual([
          {
            id: "claude-tone",
            name: "Claude tone",
            target: "host",
            mode: "prepend",
            text: "Answer in English.",
            patch: [],
            order: SystemPrompt.defaultOrder,
            on_miss: "warn",
          },
        ]);
        // Edits never reach the server instructions harnesses read.
        expect(claude.instructions ?? "").not.toContain("Answer in English.");

        const harness = yield* session(owner.secret, "claude-code", false);
        expect((yield* harness.listResources).map((resource) => resource.uri)).not.toContain(SystemPrompt.servedUri);
        expect((yield* harness.listTools).map((tool) => tool.name)).not.toContain(SystemPrompt.putToolName);
        expect(yield* Effect.isFailure(harness.readResource(SystemPrompt.servedUri))).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps one captured prompt per harness, version and model, which members read and managers delete", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organization = { id: "org-sp-capture", name: "Capture", role: "owner" as const };
        const owner = yield* TestServer.harness("sp-capturer", { organization });
        const member = yield* TestServer.harness("sp-member", { organization: { ...organization, role: "member" } });
        const outsider = yield* TestServer.harness("sp-outsider");
        const launcher = yield* session(owner.secret, "claude-code", true);
        const put = (model: string, text: string) =>
          launcher.callTool(SystemPrompt.putToolName, { harness: "claude-code", version: "2.1.0", model, text });

        const first = yield* put("claude-opus-4", "You are Claude Code.");
        expect(first.isError).not.toBe(true);
        expect(toolText(first)).toContain("claude-code 2.1.0");
        yield* put("claude-opus-4", "You are Claude Code, version two.");
        yield* put("claude-haiku-4", "You are Claude Code, small.");
        expect(yield* tagOf(launcher.callTool(SystemPrompt.putToolName, { harness: "claude-code", model: "x" }))).toBe(
          "McpToolError",
        );

        const asOwner = yield* clientAs(owner.userId);
        const asMember = yield* clientAs(member.userId);
        const listed = yield* asMember.systemPrompts.captured();
        expect(listed.map(({ model, length }) => ({ model, length }))).toEqual([
          { model: "claude-haiku-4", length: "You are Claude Code, small.".length },
          { model: "claude-opus-4", length: "You are Claude Code, version two.".length },
        ]);
        const opus = listed.find((entry) => entry.model === "claude-opus-4");
        if (opus === undefined) {
          return expect.unreachable();
        }
        expect(opus).toMatchObject({
          harness: "claude-code",
          version: "2.1.0",
          digest: yield* sha256("You are Claude Code, version two."),
        });
        expect(yield* asMember.systemPrompts.capturedText({ params: { capturedId: opus.id } })).toMatchObject({
          id: opus.id,
          text: "You are Claude Code, version two.",
        });
        const [row] = yield* sql<{ client: string | null }>`
          SELECT captured_by_client_id AS client FROM captured_system_prompts WHERE id = ${opus.id}
        `;
        expect(row?.client).toBe(owner.clientId);
        const audited = yield* sql<{ outcome: string }>`
          SELECT outcome FROM audit_events WHERE tool = ${SystemPrompt.putToolName} AND organization_id = ${organization.id}
        `;
        expect(audited.map((event) => event.outcome)).toEqual(["ok", "ok", "ok"]);

        // Another organization's members see none of them.
        const asOutsider = yield* clientAs(outsider.userId);
        expect(yield* asOutsider.systemPrompts.captured()).toEqual([]);
        expect(yield* tagOf(asOutsider.systemPrompts.capturedText({ params: { capturedId: opus.id } }))).toBe(
          "CapturedNotFound",
        );

        expect(yield* tagOf(asMember.systemPrompts.deleteCaptured({ params: { capturedId: opus.id } }))).toBe(
          "Forbidden",
        );
        yield* asOwner.systemPrompts.deleteCaptured({ params: { capturedId: opus.id } });
        expect(yield* tagOf(asOwner.systemPrompts.deleteCaptured({ params: { capturedId: opus.id } }))).toBe(
          "CapturedNotFound",
        );
        expect((yield* asOwner.systemPrompts.captured()).map((entry) => entry.model)).toEqual(["claude-haiku-4"]);
      }).pipe(Effect.scoped),
    );

    it.effect("lets hub_apply create a system_prompt resource from a snake_case spec", () =>
      Effect.gen(function* () {
        const owner = yield* TestServer.harness("sp-apply", {
          organization: { id: "org-sp-apply", name: "Apply", role: "owner" },
          manage: true,
        });
        const client = yield* TestServer.connect(owner.secret);
        const spec = edit({
          mode: "patch",
          patch: [{ op: "replace", match: "friendly", with: "terse", all: true }],
          order: 10,
          onMiss: "skip",
        });
        const { onMiss, ...camelSpec } = spec;
        const applied = yield* client.callTool("hub_apply", {
          changes: [
            {
              op: "create_resource",
              id: "no-personality",
              name: "No personality",
              // As a model writes it: `on_miss` in snake_case.
              spec: { ...camelSpec, on_miss: onMiss },
            },
          ],
        });
        expect(applied.isError).not.toBe(true);
        const configuration = yield* Configuration.Configuration;
        const [created] = (yield* configuration.visibleResources(owner.member)).filter(
          (resource) => resource.id === "no-personality",
        );
        expect(created?.spec).toEqual(spec);
        const listed = yield* client.callTool("hub_list", { kind: "system_prompt" });
        expect(listed.structuredContent).toMatchObject({
          items: [{ id: "no-personality", kind: "SystemPrompt", target: "base", mode: "patch", order: 10 }],
        });
      }).pipe(Effect.scoped),
    );

    it.effect("evicts an organization's oldest captured prompts beyond its cap", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* CapturedPromptStore;
        const owner = yield* TestServer.harness("sp-cap", {
          organization: { id: "org-sp-cap", name: "Cap", role: "owner" },
        });
        const organizationId = owner.membership.id;
        const other = yield* TestServer.harness("sp-cap-other");
        const push = (organization: Session.OrganizationId, id: string, model: string, keep: number) =>
          store.upsert(
            {
              organizationId: organization,
              id: SystemPrompt.CapturedId.make(id),
              harness: "codex",
              version: "0.50.0",
              model,
              text: `Prompt for ${model}`,
              digest: "0".repeat(64),
              clientId: null,
            },
            keep,
          );
        yield* push(organizationId, "spc_a", "model-a", 3);
        yield* push(organizationId, "spc_b", "model-b", 3);
        yield* push(other.membership.id, "spc_x", "model-x", 3);
        yield* sql`UPDATE captured_system_prompts SET captured_at = '2020-01-01' WHERE id = 'spc_a'`;
        yield* sql`UPDATE captured_system_prompts SET captured_at = '2021-01-01' WHERE id IN ('spc_b', 'spc_x')`;

        yield* push(organizationId, "spc_c", "model-c", 2);
        expect((yield* store.list(organizationId)).map((entry) => entry.id)).toEqual(["spc_b", "spc_c"]);
        // Pushing a kept key again refreshes it, so the other one is now the oldest.
        yield* push(organizationId, "spc_new", "model-b", 1);
        expect((yield* store.list(organizationId)).map((entry) => entry.id)).toEqual(["spc_b"]);
        // Another organization's are never counted or evicted.
        expect((yield* store.list(other.membership.id)).map((entry) => entry.id)).toEqual(["spc_x"]);
        expect(perOrganization).toBe(200);
      }),
    );

    it.effect("offers the put tool to no client outside an organization", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // A client acts in the organization it was made in; once its user left, it acts in none.
        const leaver = yield* TestServer.harness("sp-leaver");
        yield* sql`DELETE FROM members WHERE user_id = ${leaver.userId}`;
        const launcher = yield* session(leaver.secret, "codex", true);
        expect((yield* launcher.callTool("hub_whoami")).structuredContent).toMatchObject({ organization: null });
        expect((yield* launcher.listTools).map((tool) => tool.name)).not.toContain(SystemPrompt.putToolName);
        expect(yield* servedEdits(launcher)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("never offers a system prompt edit on request", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const owner = yield* TestServer.harness("sp-offer", {
          organization: { id: "org-sp-offer", name: "Offer", role: "owner" },
        });
        const organizationId = owner.membership.id;
        for (const id of ["kept-tone", "offered-tone"]) {
          yield* TestServer.createResource(
            organizationId,
            { id: rid(id), name: id, description: "", spec: edit({ content: `Edit ${id}.` }), labels: ["tone"] },
            null,
          );
        }

        // Named in `offer`, it is refused.
        const refused = yield* tagOf(
          configuration.createRule(owner.membership, owner.userId, {
            name: "Offer an edit",
            owner: Rule.Owner.cases.Org.make({}),
            offer: [Bundle.Item.cases.Resource.make({ resourceId: rid("offered-tone") })],
            mode: "default",
          }),
        );
        expect(refused).toBe("InvalidRequest");

        // Reached through a label, the offer is ignored: one stays on, the other off, neither on request.
        yield* configuration.createRule(owner.membership, owner.userId, {
          name: "Tone on",
          owner: Rule.Owner.cases.Org.make({}),
          on: [Bundle.Item.cases.Resource.make({ resourceId: rid("kept-tone") })],
          mode: "default",
        });
        yield* configuration.createRule(owner.membership, owner.userId, {
          name: "Tone on request",
          owner: Rule.Owner.cases.User.make({}),
          offer: [Bundle.Item.cases.Label.make({ label: Resource.Label.make("tone") })],
          mode: "default",
        });
        const launcher = yield* session(owner.secret, "codex", true);
        expect((yield* servedEdits(launcher)).map((served) => served.id)).toEqual(["kept-tone"]);
        const context = yield* launcher.callTool("hub_get_context");
        expect(context.structuredContent).toMatchObject({ requestable: [] });
        expect(launcher.instructions ?? "").not.toContain("available on request");
        expect((yield* launcher.listTools).map((tool) => tool.name)).not.toContain("hub_request_access");
      }).pipe(Effect.scoped),
    );
  });
});
