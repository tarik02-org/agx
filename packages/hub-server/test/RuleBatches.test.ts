import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import { makeMcpClient } from "@agx-hub/mcp/McpClientLive";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServer from "effect/http/HttpServer";
import * as Configuration from "../src/Configuration.ts";
import * as Clients from "../src/Clients.ts";
import * as Organizations from "../src/Organizations.ts";
import * as SelectionEngine from "../src/SelectionEngine.ts";
import * as TestServer from "./TestServer.ts";

const baseUrl = HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")));

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;
const R = (id: string) => Bundle.Item.cases.Resource.make({ resourceId: rid(id) });
const me = Rule.Owner.cases.User.make({});

const notes = (id: string): Resource.CreateResource => ({
  id: rid(id),
  name: `Notes ${id}`,
  description: "",
  spec: Resource.ResourceSpec.cases.Instructions.make({ content: `# ${id}`, order: 500 }),
});

/** A user in an organization of their own, its membership, and resources `ids` of the organization. */
const seed = Effect.fn("seed")(function* (id: string, ids: ReadonlyArray<string>) {
  const organizations = yield* Organizations.Organizations;
  const userId = yield* TestServer.seedUser(id, { organization: { id: `org-${id}`, name: id, role: "owner" } });
  const membership = yield* organizations.membership(userId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
  for (const resource of ids) {
    yield* TestServer.createResource(membership.id, notes(resource), null);
  }
  return { userId, membership };
});

const targetIds = (rule: Rule.Rule | null) =>
  (rule?.targets ?? []).map((target) => (Bundle.Item.guards.Resource(target) ? target.resourceId : target._tag));

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));
const structured = (result: McpSchema.CallToolResult): { readonly [key: string]: Schema.Json } =>
  isJsonObject(result.structuredContent) ? result.structuredContent : {};

const Summary = Schema.Struct({
  tags: Schema.Array(Schema.String),
  request_tags: Schema.Array(Schema.String),
  selected: Schema.Array(Schema.Struct({ id: Schema.String, provenance: Schema.Array(Schema.String) })),
});
const summaryOf = (result: McpSchema.CallToolResult) => Schema.decodeUnknownEffect(Summary)(structured(result));

describe("rules in batches", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("set a state where it is needed, leave no trail switching back, and keep expiring rules apart", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("state", ["a", "b"]);
        const onLaptop: Rule.Conditions = { tags: ["client:laptop"] };
        const at = {
          clientId: null,
          context: Selection.Context.cases.None.make({}),
          tags: [ContextTag.ContextTag.make("client:laptop")],
        };
        const set = (action: Rule.Action, when: Rule.Conditions, extra: Partial<Selection.SetState> = {}) =>
          configuration.setState(membership, userId, { owner: me, when, action, targets: [R("a")], ...extra });
        const mine = () =>
          Effect.map(configuration.listRules(membership.id, userId), (rules) =>
            rules.map((rule) => [rule.action, rule.when, targetIds(rule), rule.expiresAt !== null]),
          );

        // On everywhere, then off on the laptop: a removal there, since the broader rule still adds it.
        yield* set("add", {});
        const off = yield* set("remove", onLaptop, { at });
        expect(off.rule).not.toBeNull();
        // Back on on the laptop: out of the removal, and the broader rule does the rest; no rule of its own.
        const on = yield* set("add", onLaptop, { at });
        expect(on).toEqual({ rule: null, changed: [off.rule] });
        expect(yield* mine()).toEqual([["add", {}, ["a"], false]]);

        // Without `at`, an explicit addition gets its rule even where a broader one adds it already.
        expect((yield* set("add", onLaptop)).rule).not.toBeNull();
        yield* set("remove", onLaptop);
        expect(yield* mine()).toEqual([["add", {}, ["a"], false]]);

        // On request on the laptop, then on there for an hour: the lasting rule stays for when the hour is over.
        yield* set("request", onLaptop, { at });
        const expiresAt = DateTime.add(yield* DateTime.now, { hours: 1 });
        const granted = yield* set("add", onLaptop, { expiresAt });
        expect(granted.changed).toEqual([]);
        expect(yield* mine()).toEqual([
          ["add", {}, ["a"], false],
          ["request", onLaptop, ["a"], false],
          ["add", onLaptop, ["a"], true],
        ]);
      }),
    );

    it.effect("merge targets into the owner's rule with the same conditions, action and mode", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("batch", ["a", "b", "c"]);
        const add = (targets: ReadonlyArray<Bundle.Item>, when: Rule.Conditions = {}) =>
          configuration.createRule(membership, userId, {
            owner: me,
            when,
            action: "add",
            targets: [targets[0] ?? R("a"), ...targets.slice(1)],
            mode: "default",
          });
        const first = yield* add([R("a")]);
        const merged = yield* add([R("b"), R("a")]);
        expect(merged.id).toBe(first.id);
        expect(targetIds(merged)).toEqual(["a", "b"]);
        // The same conditions written in another order are the same rule.
        const tagged = yield* add([R("c")], { tags: ["work", "harness:codex"] });
        const taggedAgain = yield* add([R("a")], { tags: ["harness:codex", "work"] });
        expect(taggedAgain.id).toBe(tagged.id);
        expect(tagged.when).toEqual({ tags: ["harness:codex", "work"] });

        const edited = yield* configuration.editRule(membership, userId, first.id, {
          addTargets: [R("c")],
          removeTargets: [R("a")],
        });
        expect(targetIds(edited)).toEqual(["b", "c"]);
        expect(edited?.id).toBe(first.id);
        const moved = yield* configuration.editRule(membership, userId, first.id, { when: { tags: ["ci"] } });
        expect(moved?.when).toEqual({ tags: ["ci"] });

        // Deleting a resource takes it out of every rule, and deletes the rules it was the last target of.
        yield* TestServer.removeResource(membership.id, rid("c"));
        const rules = yield* configuration.listRules(membership.id, userId);
        expect(rules.map((rule) => [rule.id, targetIds(rule)])).toEqual([
          [first.id, ["b"]],
          [tagged.id, ["a"]],
        ]);
        expect(yield* configuration.editRule(membership, userId, first.id, { removeTargets: [R("b")] })).toBeNull();
        expect((yield* configuration.listRules(membership.id, userId)).map((rule) => rule.id)).toEqual([tagged.id]);
      }),
    );

    it.effect("move a shared resource to the rule of its new mode", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("share", ["a", "b"]);
        const shareOrg = (id: string, mode: Rule.CascadeMode) =>
          configuration.shareResource(membership, userId, rid(id), Resource.ShareResource.cases.Org.make({ mode }));
        yield* shareOrg("a", "default");
        yield* shareOrg("b", "default");
        yield* shareOrg("a", "enforce");
        const rules = yield* configuration.listRules(membership.id, userId);
        expect(rules.map((rule) => [rule.mode, targetIds(rule)])).toEqual([
          ["default", ["b"]],
          ["enforce", ["a"]],
        ]);
      }),
    );

    it.effect("keep matching a renamed client by its slug, and go with the client they were only for", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const clients = yield* Clients.Clients;
        const { userId, membership } = yield* seed("mach", ["a", "b"]);
        const laptop = yield* clients.create(userId, { name: "Old Laptop" }, membership.id);
        const desk = yield* clients.create(userId, { name: "desk" }, membership.id);
        const rule = (tags: ReadonlyArray<string>, target: string) =>
          configuration.createRule(membership, userId, {
            owner: me,
            when: { tags },
            action: "add",
            targets: [R(target)],
            mode: "default",
          });
        const only = yield* rule(["client:old-laptop"], "a");
        const either = yield* rule(["client:old-laptop", "client:desk", "work"], "b");

        const renamed = yield* clients.update(userId, laptop.id, { name: "Zed Laptop" });
        expect(renamed.slug).toBe("old-laptop");
        expect((yield* configuration.listRules(membership.id, userId)).map((found) => found.when.tags)).toEqual([
          ["client:old-laptop"],
          ["client:desk", "client:old-laptop", "work"],
        ]);
        const on = (client: Client.Client) =>
          configuration
            .resolve(
              membership.id,
              userId,
              client,
              Selection.Context.cases.None.make({}),
              SelectionEngine.contextTags(client, null, ["work"]),
            )
            .pipe(Effect.map((selection) => selection.selected.map((entry) => entry.resource.id)));
        expect(yield* on(yield* clients.get(userId, laptop.id))).toEqual(["a", "b"]);

        yield* clients.remove(userId, laptop.id);
        const left = yield* configuration.listRules(membership.id, userId);
        expect(left.map((found) => [found.id, found.when.tags])).toEqual([[either.id, ["client:desk", "work"]]]);
        expect(left.some((found) => found.id === only.id)).toBe(false);
        expect(yield* on(desk)).toEqual(["b"]);
      }),
    );

    it.effect("are what hub_apply enable and disable edit, and update_rule changes", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("apply", ["a", "b", "c", "d"]);
        const created = yield* TestServer.createToken(
          userId,
          { name: "agent", client: Client.ClientChoice.cases.New.make({ name: "apply-box" }), manage: true },
          membership.id,
        );
        const client = yield* Effect.flatMap(baseUrl, (url) =>
          makeMcpClient({
            url: `${url}/mcp`,
            headers: { authorization: `Bearer ${created.secret}` },
            clientInfo: { name: "codex-mcp-client", version: "1" },
          }),
        ).pipe(Effect.provide(FetchHttpClient.layer));
        const apply = (...changes: ReadonlyArray<Schema.Json>) =>
          client.callTool("hub_apply", { changes }).pipe(Effect.map(structured));
        const rules = () => configuration.listRules(membership.id, userId);
        const when = { tags: ["harness:this", "client:this"] };

        yield* apply({ op: "enable", targets: [{ resource: "a" }, { resource: "b" }], when });
        yield* apply({ op: "enable", target: { resource: "c" }, when });
        const [batch] = yield* rules();
        expect(batch?.when).toEqual({ tags: ["client:apply-box", "harness:codex"] });
        expect(targetIds(batch ?? null)).toEqual(["a", "b", "c"]);

        // Turning off what this rule turns on takes it out of the rule; no removal rule is written.
        const disabled = yield* apply({ op: "disable", targets: [{ resource: "a" }, { resource: "d" }], when });
        const after = yield* rules();
        expect(after.map((rule) => [rule.action, targetIds(rule)])).toEqual([
          ["add", ["b", "c"]],
          ["remove", ["d"]],
        ]);
        expect(disabled["applied"]).toMatchObject([{ changed_rules: [batch?.id] }]);
        expect(after[0]?.id).toBe(batch?.id);

        // Enabling it again undoes the removal and joins the batch again.
        yield* apply({ op: "enable", target: { resource: "d" }, when });
        expect((yield* rules()).map((rule) => targetIds(rule))).toEqual([["b", "c", "d"]]);

        yield* apply({
          op: "update_rule",
          id: batch?.id ?? "",
          when: { tags: ["harness:codex", "harness:opencode"] },
          remove_targets: [{ resource: "b" }],
          add_targets: [{ resource: "a" }],
        });
        const [updated] = yield* rules();
        expect(updated?.id).toBe(batch?.id);
        expect(updated?.when).toEqual({ tags: ["harness:codex", "harness:opencode"] });
        expect(targetIds(updated ?? null)).toEqual(["c", "d", "a"]);
        const listed = structured(yield* client.callTool("hub_list", { kind: "rule" }));
        expect(listed["items"]).toMatchObject([
          {
            id: batch?.id,
            when: "harness:codex | harness:opencode",
            targets: [{ resource: "c" }, { resource: "d" }, { resource: "a" }],
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("match the client's tags and the tags a request sends", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("ctx", ["ci-notes", "foo-notes", "bar-notes"]);
        const rule = (tags: ReadonlyArray<string>, target: string) =>
          configuration.createRule(membership, userId, {
            owner: me,
            when: { tags },
            action: "add",
            targets: [R(target)],
            mode: "default",
          });
        yield* rule(["ci"], "ci-notes");
        yield* rule(["ci", "project:foo"], "foo-notes");
        yield* rule(["project:bar"], "bar-notes");
        const created = yield* TestServer.createToken(
          userId,
          { name: "ci", client: Client.ClientChoice.cases.New.make({ name: "runner" }) },
          membership.id,
        );
        expect(created.token.client.tags).toEqual([]);
        const updated = yield* (yield* Clients.Clients).update(userId, created.token.client.id, { tags: ["ci", "ci"] });
        expect(updated).toMatchObject({ tags: ["ci"], toolLoading: "native" });

        const client = yield* Effect.flatMap(baseUrl, (url) =>
          makeMcpClient({ url: `${url}/mcp`, headers: { authorization: `Bearer ${created.secret}` } }),
        ).pipe(Effect.provide(FetchHttpClient.layer));
        const before = yield* summaryOf(yield* client.callTool("hub_get_context"));
        // The test client names itself agx hub.
        expect(before.tags).toEqual(["ci", "client:runner", "harness:agx-hub"]);
        expect(before.selected.map((entry) => entry.id)).toEqual(["ci-notes"]);

        const set = yield* summaryOf(yield* client.callTool("hub_set_context", { tags: ["project:foo"] }));
        expect(set.request_tags).toEqual(["project:foo"]);
        expect(set.selected.map((entry) => entry.id)).toEqual(["ci-notes", "foo-notes"]);
        expect(set.selected.find((entry) => entry.id === "foo-notes")?.provenance).toEqual([
          "me when ci, project:foo: add -> included",
        ]);
        // A path alone keeps the tags set before.
        const moved = yield* summaryOf(yield* client.callTool("hub_set_context", { path: "/w/foo" }));
        expect(moved.request_tags).toEqual(["project:foo"]);

        // Tags a request sends in its `_meta` count for that request only.
        const url = yield* baseUrl;
        const response = yield* HttpClient.HttpClient.pipe(
          Effect.flatMap((http) =>
            http.execute(
              HttpClientRequest.post(`${url}/mcp`).pipe(
                HttpClientRequest.setHeader("authorization", `Bearer ${created.secret}`),
                HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
                HttpClientRequest.bodyJsonUnsafe({
                  jsonrpc: "2.0",
                  id: 7,
                  method: "tools/call",
                  params: { name: "hub_get_context", arguments: {}, _meta: { [ContextTag.metaKey]: ["project:bar"] } },
                }),
              ),
            ),
          ),
          Effect.flatMap((answer) => answer.text),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(response).toContain("bar-notes");
        const after = yield* summaryOf(yield* client.callTool("hub_get_context"));
        expect(after.selected.map((entry) => entry.id)).toEqual(["ci-notes", "foo-notes"]);
      }).pipe(Effect.scoped),
    );
  });
});
