import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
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

const idsOf = (targets: ReadonlyArray<Bundle.Item>) =>
  targets.map((target) => (Bundle.Item.guards.Resource(target) ? target.resourceId : target._tag));
const targetIds = (rule: Rule.Rule | null) =>
  idsOf(rule === null ? [] : Rule.targetsOf(rule).map(({ target }) => target));
/** A rule's lists that hold targets, each as the action it takes and its targets. */
const batchesOf = (rule: Rule.Rule) =>
  Rule.lists.flatMap((list) =>
    rule[list].length === 0 ? [] : [{ action: Rule.actionOf[list], ids: idsOf(rule[list]) }],
  );

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));
const structured = (result: McpSchema.CallToolResult): { readonly [key: string]: Schema.Json } =>
  isJsonObject(result.structuredContent) ? result.structuredContent : {};

const Summary = Schema.Struct({
  signals: Schema.Array(Schema.String),
  request_signals: Schema.Array(Schema.String),
  selected: Schema.Array(Schema.Struct({ id: Schema.String, provenance: Schema.Array(Schema.String) })),
});
const summaryOf = (result: McpSchema.CallToolResult) => Schema.decodeUnknownEffect(Summary)(structured(result));

describe("rules in batches", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("set a state where it is needed, leave no trail switching back, and keep expiring rules apart", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("state", ["a", "b"]);
        const onLaptop: Rule.Conditions = { signals: ["client:laptop"] };
        const at = {
          clientId: null,
          context: Selection.Context.cases.None.make({}),
          signals: [ContextSignal.ContextSignal.make("client:laptop")],
        };
        const set = (action: Rule.Action, when: Rule.Conditions, extra: Partial<Selection.SetState> = {}) =>
          configuration.setState(membership, userId, { owner: me, when, action, targets: [R("a")], ...extra });
        const mine = () =>
          Effect.map(configuration.listRules(membership.id, userId), (rules) =>
            rules.flatMap((rule) =>
              batchesOf(rule).map(({ action, ids }) => [action, rule.when, ids, rule.expiresAt !== null]),
            ),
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

    it.effect("allow multiple named rules at the same scope and edit/delete them cleanly", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("batch", ["a", "b", "c"]);
        const add = (name: string, targets: ReadonlyArray<Bundle.Item>, when: Rule.Conditions = {}) =>
          configuration.createRule(membership, userId, {
            name,
            owner: me,
            when,
            on: [targets[0] ?? R("a"), ...targets.slice(1)],
            mode: "default",
          });
        const first = yield* add("Core", [R("a")]);
        const second = yield* add("Extra", [R("b")]);
        expect(second.id).not.toBe(first.id);
        expect(targetIds(first)).toEqual(["a"]);
        expect(targetIds(second)).toEqual(["b"]);
        // Conditions written in another order are still normalized deterministically.
        const tagged = yield* add("Codex work", [R("c")], { signals: ["work", "harness:codex"] });
        expect(tagged.when).toEqual({ signals: ["harness:codex", "work"] });

        const edited = yield* configuration.editRule(membership, userId, first.id, {
          on: [R("c")],
          removeTargets: [R("a")],
        });
        expect(targetIds(edited)).toEqual(["c"]);
        expect(edited?.id).toBe(first.id);
        const moved = yield* configuration.editRule(membership, userId, first.id, { when: { signals: ["ci"] } });
        expect(moved?.when).toEqual({ signals: ["ci"] });

        // Deleting a resource takes it out of every rule, and deletes the rules it was the last target of.
        yield* TestServer.removeResource(membership.id, rid("c"));
        const rules = yield* configuration.listRules(membership.id, userId);
        expect(rules.map((rule) => [rule.id, targetIds(rule)])).toEqual([[second.id, ["b"]]]);
        expect(yield* configuration.editRule(membership, userId, second.id, { removeTargets: [R("b")] })).toBeNull();
        expect(yield* configuration.listRules(membership.id, userId)).toEqual([]);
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
        const rule = (signals: ReadonlyArray<string>, target: string) =>
          configuration.createRule(membership, userId, {
            name: `Rule for ${target}`,
            owner: me,
            when: { signals },
            on: [R(target)],
            mode: "default",
          });
        const only = yield* rule(["client:old-laptop"], "a");
        const either = yield* rule(["client:old-laptop", "client:desk", "work"], "b");

        const renamed = yield* clients.update(userId, laptop.id, { name: "Zed Laptop" });
        expect(renamed.slug).toBe("old-laptop");
        expect((yield* configuration.listRules(membership.id, userId)).map((found) => found.when.signals)).toEqual([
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
              SelectionEngine.contextSignals(client, null, ["work"]),
            )
            .pipe(Effect.map((selection) => selection.selected.map((entry) => entry.resource.id)));
        expect(yield* on(yield* clients.get(userId, laptop.id))).toEqual(["a", "b"]);

        yield* clients.remove(userId, laptop.id);
        const left = yield* configuration.listRules(membership.id, userId);
        expect(left.map((found) => [found.id, found.when.signals])).toEqual([[either.id, ["client:desk", "work"]]]);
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
          TestServer.mcpClient({
            url: `${url}/mcp`,
            headers: { authorization: `Bearer ${created.secret}` },
            clientInfo: { name: "codex-mcp-client", version: "1" },
          }),
        ).pipe(Effect.provide(FetchHttpClient.layer));
        const apply = (...changes: ReadonlyArray<Schema.Json>) =>
          client.callTool("hub_apply", { changes }).pipe(Effect.map(structured));
        const rules = () => configuration.listRules(membership.id, userId);
        const when = { signals: ["harness:this", "client:this"] };

        yield* apply({ op: "enable", targets: [{ resource: "a" }, { resource: "b" }], when });
        yield* apply({ op: "enable", target: { resource: "c" }, when });
        const [batch] = yield* rules();
        expect(batch?.when).toEqual({ signals: ["client:apply-box", "harness:codex"] });
        expect(targetIds(batch ?? null)).toEqual(["a", "b", "c"]);

        // Turning off what this rule turns on takes it out of the rule; no removal rule is written.
        const disabled = yield* apply({ op: "disable", targets: [{ resource: "a" }, { resource: "d" }], when });
        const after = yield* rules();
        expect(after.flatMap((rule) => batchesOf(rule).map(({ action, ids }) => [action, ids]))).toEqual([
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
          when: { signals: ["harness:codex", "harness:opencode"] },
          remove_targets: [{ resource: "b" }],
          on: [{ resource: "a" }],
        });
        const [updated] = yield* rules();
        expect(updated?.id).toBe(batch?.id);
        expect(updated?.when).toEqual({ signals: ["harness:codex", "harness:opencode"] });
        expect(targetIds(updated ?? null)).toEqual(["c", "d", "a"]);
        const listed = structured(yield* client.callTool("hub_list", { kind: "rule" }));
        expect(listed["items"]).toMatchObject([
          {
            id: batch?.id,
            when: "harness:codex | harness:opencode",
            on: [{ resource: "c" }, { resource: "d" }, { resource: "a" }],
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("keep each target in one list of a rule, and move targets between the lists of one batch", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("lists", ["a", "b", "c"]);
        const rule = yield* configuration.createRule(membership, userId, {
          name: "Curated",
          owner: me,
          on: [R("a")],
          offer: [R("b")],
          off: [R("c")],
          mode: "default",
        });
        expect(batchesOf(rule)).toEqual([
          { action: "add", ids: ["a"] },
          { action: "request", ids: ["b"] },
          { action: "remove", ids: ["c"] },
        ]);

        // A target in two lists is refused, in a new rule and in a changed one; so is a rule without targets or tightenings.
        const twice = yield* configuration
          .createRule(membership, userId, { name: "Bad", owner: me, on: [R("a")], off: [R("a")], mode: "default" })
          .pipe(Effect.flip);
        expect(twice._tag).toBe("InvalidRequest");
        expect(twice.message).toContain("more than one list");
        const changed = yield* configuration
          .updateRule(membership, userId, rule.id, {
            name: "Curated",
            owner: me,
            on: [R("a"), R("b")],
            offer: [R("b")],
            mode: "default",
          })
          .pipe(Effect.flip);
        expect(changed._tag).toBe("InvalidRequest");
        const empty = yield* configuration
          .createRule(membership, userId, { name: "Empty", owner: me, mode: "default" })
          .pipe(Effect.flip);
        expect(empty._tag).toBe("InvalidRequest");

        // Editing a rule moves a target between its lists.
        const edited = yield* configuration.editRule(membership, userId, rule.id, { on: [R("c")], off: [R("a")] });
        expect(edited === null ? [] : batchesOf(edited)).toEqual([
          { action: "add", ids: ["c"] },
          { action: "request", ids: ["b"] },
          { action: "remove", ids: ["a"] },
        ]);

        // A quick switch writes to a quick rule rather than overwriting the curated manual rule.
        const set = yield* configuration.setState(membership, userId, {
          owner: me,
          action: "request",
          targets: [R("a")],
        });
        expect(set.rule).not.toBeNull();
        expect(set.rule).not.toBe(rule.id);
        // Switching again reuses the quick rule and moves the target inside it.
        const setAgain = yield* configuration.setState(membership, userId, {
          owner: me,
          action: "add",
          targets: [R("a")],
        });
        expect(setAgain.rule).toBe(set.rule);
        const rules = yield* configuration.listRules(membership.id, userId);
        expect(rules.map((found) => [found.id, found.kind, batchesOf(found)])).toEqual([
          [
            rule.id,
            "manual",
            [
              { action: "add", ids: ["c"] },
              { action: "request", ids: ["b"] },
              { action: "remove", ids: ["a"] },
            ],
          ],
          [set.rule, "quick", [{ action: "add", ids: ["a"] }]],
        ]);
      }),
    );

    it.effect("match the client's signals and the signals a request sends", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const { userId, membership } = yield* seed("ctx", ["ci-notes", "foo-notes", "bar-notes"]);
        const rule = (signals: ReadonlyArray<string>, target: string) =>
          configuration.createRule(membership, userId, {
            name: `Enable ${target}`,
            owner: me,
            when: { signals },
            on: [R(target)],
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
        expect(created.token.client.signals).toEqual([]);
        const updated = yield* (yield* Clients.Clients).update(userId, created.token.client.id, {
          signals: ["ci", "ci"],
        });
        expect(updated).toMatchObject({ signals: ["ci"], toolLoading: "native" });

        const client = yield* Effect.flatMap(baseUrl, (url) =>
          TestServer.mcpClient({ url: `${url}/mcp`, headers: { authorization: `Bearer ${created.secret}` } }),
        ).pipe(Effect.provide(FetchHttpClient.layer));
        const before = yield* summaryOf(yield* client.callTool("hub_get_context"));
        // The test client names itself agx hub.
        expect(before.signals).toEqual(["ci", "client:runner", "harness:agx-hub"]);
        expect(before.selected.map((entry) => entry.id)).toEqual(["ci-notes"]);

        const set = yield* summaryOf(yield* client.callTool("hub_set_context", { signals: ["project:foo"] }));
        expect(set.request_signals).toEqual(["project:foo"]);
        expect(set.selected.map((entry) => entry.id)).toEqual(["ci-notes", "foo-notes"]);
        expect(set.selected.find((entry) => entry.id === "foo-notes")?.provenance).toEqual([
          '"Enable foo-notes" (me when ci, project:foo): add -> included',
        ]);
        // A path alone keeps the signals set before.
        const moved = yield* summaryOf(yield* client.callTool("hub_set_context", { path: "/w/foo" }));
        expect(moved.request_signals).toEqual(["project:foo"]);

        // Signals a request sends in its `_meta` count for that request only.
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
                  params: {
                    name: "hub_get_context",
                    arguments: {},
                    _meta: { [ContextSignal.metaKey]: ["project:bar"] },
                  },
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
