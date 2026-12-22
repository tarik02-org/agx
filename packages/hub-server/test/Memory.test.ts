import * as Approval from "@agx-hub/domain/Approval";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Memory from "@agx-hub/domain/Memory";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpClient from "@agx-hub/mcp/McpClient";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Cleanup from "../src/Cleanup.ts";
import { makeCleanup } from "../src/CleanupLive.ts";
import * as Clients from "../src/Clients.ts";
import * as MemoryCatalog from "../src/memory/MemoryCatalog.ts";
import * as TestServer from "./TestServer.ts";

const webAs = (userId: Session.UserId) =>
  Effect.gen(function* () {
    const cookie = yield* TestServer.signIn(userId);
    return yield* HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    });
  });

type Harness = McpClient.McpClient["Service"];

const callError = (client: Harness, tool: string, args: McpSchema.ToolArguments) =>
  client.callTool(tool, args).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

const Ref = Schema.Struct({ id: Memory.MemoryId, version: Schema.Int, name: Schema.String, scope: Schema.String });
const decodeApplied = Schema.decodeUnknownEffect(Schema.Struct({ applied: Schema.Array(Ref) }));
const decodePending = Schema.decodeUnknownEffect(Schema.Struct({ call_id: Schema.String }));
const decodeFound = Schema.decodeUnknownEffect(Schema.Struct({ memories: Schema.Array(Ref) }));

const memory = (name: string, description = `About ${name}`) => ({
  name,
  description,
  type: "project",
  body: `The text of ${name}.`,
});

const save = (client: Harness, args: McpSchema.ToolArguments) =>
  client.callTool("hub_memory_save", args).pipe(
    Effect.flatMap((result) => decodeApplied(result.structuredContent)),
    Effect.flatMap(({ applied }) => Effect.fromNullishOr(applied[0])),
  );

const found = (client: Harness, args: McpSchema.ToolArguments = {}) =>
  client.callTool("hub_memory_search", args).pipe(
    Effect.flatMap((result) => decodeFound(result.structuredContent)),
    Effect.map(({ memories }) => memories.map(({ name }) => name)),
  );

const switchId = Resource.ResourceId.make("memory");

/** An organization whose owner has memory on everywhere, with the owner's harness and web app. */
const remembering = Effect.fn("remembering")(function* (id: string, options: { readonly manage?: boolean } = {}) {
  const harness = yield* TestServer.harness(id, { manage: options.manage ?? false });
  const web = yield* webAs(harness.userId);
  yield* web.resources.create({
    payload: { id: switchId, name: "Memory", description: "", spec: Resource.ResourceSpec.cases.Memory.make({}) },
  });
  yield* web.rules.setState({
    payload: {
      owner: Rule.Owner.cases.User.make({}),
      action: "add",
      targets: [Bundle.Item.cases.Resource.make({ resourceId: switchId })],
    },
  });
  return { ...harness, web };
});

/** Another client of the person, with a token. */
const secondClient = Effect.fn("secondClient")(function* (
  harness: { readonly userId: Session.UserId; readonly membership: Session.Membership },
  name: string,
) {
  const clients = yield* Clients.Clients;
  const client = yield* clients.create(harness.userId, { name }, harness.membership.id);
  const token = yield* clients.createApiToken(harness.userId, client.id, { name: "agent" });
  return { clientId: client.id, secret: token.secret };
});

const at = (client: Harness, path: string, remote?: string) =>
  client.callTool("hub_set_context", remote === undefined ? { path } : { path, git_remote: remote });

const personalContext = (id: string, clause: NamedContext.MatchClause) => ({
  id: NamedContext.ContextId.make(id),
  name: id,
  description: "",
  clauses: [clause],
  personal: true,
});

describe("agent memory", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("is off until a rule turns it on, and off again where a rule says so", () =>
      Effect.gen(function* () {
        const { secret, userId } = yield* TestServer.harness("mem-off");
        const web = yield* webAs(userId);
        const tools = Effect.gen(function* () {
          const client = yield* TestServer.connect(secret);
          return {
            listed: (yield* client.listTools).map((tool) => tool.name).filter((name) => name.includes("memory")),
            told: (client.instructions ?? "").includes("hub_memory_get"),
          };
        });
        const target = Bundle.Item.cases.Resource.make({ resourceId: switchId });

        yield* web.resources.create({
          payload: { id: switchId, name: "Memory", description: "", spec: Resource.ResourceSpec.cases.Memory.make({}) },
        });
        expect(yield* tools).toEqual({ listed: [], told: false });

        yield* web.rules.setState({
          payload: { owner: Rule.Owner.cases.User.make({}), action: "add", targets: [target] },
        });
        expect(yield* tools).toEqual({
          listed: ["hub_memory_search", "hub_memory_get", "hub_memory_save", "hub_memory_delete", "hub_memory_apply"],
          told: true,
        });

        yield* web.rules.setState({
          payload: { owner: Rule.Owner.cases.User.make({}), action: "remove", targets: [target] },
        });
        expect(yield* tools).toEqual({ listed: [], told: false });
      }).pipe(Effect.scoped),
    );

    it.effect("has one switch, which owners and admins add", () =>
      Effect.gen(function* () {
        const { web, membership } = yield* remembering("mem-one");
        const spec = Resource.ResourceSpec.cases.Memory.make({});
        const again = { id: Resource.ResourceId.make("memory-2"), name: "Memory", description: "", spec };
        expect(yield* web.resources.create({ payload: again }).pipe(Effect.flip)).toEqual(
          new Resource.MemoryResourceExists({ resourceId: "memory" }),
        );
        const member = yield* TestServer.harness("mem-one-member", {
          organization: { id: membership.id, name: membership.name, role: "member" },
        });
        const asMember = yield* webAs(member.userId);
        const refused = yield* asMember.resources.create({ payload: { ...again, personal: true } }).pipe(Effect.flip);
        expect(refused._tag).toBe("Forbidden");
      }).pipe(Effect.scoped),
    );

    it.effect("reaches the sessions its scope names and no others", () =>
      Effect.gen(function* () {
        const laptop = yield* remembering("mem-scope");
        const server = yield* secondClient(laptop, "mem-scope-server");
        const here = yield* TestServer.connect(laptop.secret);
        yield* at(here, "/work/acme/api", "git@example.com:acme/api.git");
        // Without a scope, a memory is the repository's.
        expect((yield* save(here, memory("of-the-repo"))).scope).toBe("repo");
        yield* save(here, { ...memory("of-the-directory"), scope: "project", path: "/work/acme" });
        yield* save(here, { ...memory("of-the-laptop"), scope: "machine" });
        expect(yield* found(here)).toEqual(["of-the-directory", "of-the-repo", "of-the-laptop"]);

        // Another directory under /work/acme: no repository.
        yield* at(here, "/work/acme/docs");
        expect(yield* found(here)).toEqual(["of-the-directory", "of-the-laptop"]);
        // A directory whose name only starts the same is not below it.
        yield* at(here, "/work/acme-old");
        expect(yield* found(here)).toEqual(["of-the-laptop"]);

        // The same repository, cloned over HTTPS elsewhere on another client.
        const there = yield* TestServer.connect(server.secret);
        yield* at(there, "/srv/api", "https://example.com/acme/api");
        expect(yield* found(there)).toEqual(["of-the-repo"]);

        // Another person in the organization, in the same repository.
        const other = yield* TestServer.harness("mem-scope-other", {
          organization: { id: laptop.membership.id, name: laptop.membership.name, role: "admin" },
        });
        const otherWeb = yield* webAs(other.userId);
        yield* otherWeb.rules.setState({
          payload: {
            owner: Rule.Owner.cases.User.make({}),
            action: "add",
            targets: [Bundle.Item.cases.Resource.make({ resourceId: switchId })],
          },
        });
        const asOther = yield* TestServer.connect(other.secret);
        yield* at(asOther, "/work/acme/api", "git@example.com:acme/api.git");
        expect(yield* found(asOther)).toEqual([]);
        expect(yield* otherWeb.memories.list()).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("applies wherever a named context matches, and keeps that context from being deleted", () =>
      Effect.gen(function* () {
        const { secret, web, membership } = yield* remembering("mem-context", { manage: false });
        const product = personalContext("acme-product", {
          gitRemote: ["example.com/acme/api", "example.com/acme/web"],
        });
        yield* web.contexts.create({ payload: product });
        const client = yield* TestServer.connect(secret);
        yield* at(client, "/work/api", "git@example.com:acme/api.git");
        const inApi = yield* client.callTool("hub_memory_search", {});
        expect(inApi.structuredContent).toMatchObject({ contexts: [{ id: "acme-product" }] });
        const saved = yield* save(client, { ...memory("release-together"), context: "acme-product" });
        expect(saved.scope).toBe("context");
        yield* save(client, memory("api-only"));
        expect(yield* found(client)).toEqual(["api-only", "release-together"]);

        const inWeb = yield* at(client, "/work/web", "https://example.com/acme/web");
        expect(yield* found(client)).toEqual(["release-together"]);
        expect(inWeb.structuredContent).toMatchObject({
          memory: expect.stringContaining("- [context acme-product] release-together:"),
        });

        yield* at(client, "/work/other", "https://example.com/other/app");
        expect(yield* found(client)).toEqual([]);
        expect(yield* callError(client, "hub_memory_save", { ...memory("x"), context: "acme-product" })).toContain(
          "No named context",
        );

        // Another member's personal context is not to be used, even by an owner who sees it.
        const other = yield* TestServer.harness("mem-context-other", {
          organization: { id: membership.id, name: membership.name, role: "member" },
        });
        const otherWeb = yield* webAs(other.userId);
        const theirs = personalContext("theirs", { gitRemote: ["example.com/other/app"] });
        yield* otherWeb.contexts.create({ payload: theirs });
        const refused = yield* web.memories
          .create({
            payload: {
              name: "x",
              description: "X",
              type: "user",
              body: "X",
              origin: null,
              place: Memory.Place.cases.Context.make({ contextId: theirs.id }),
            },
          })
          .pipe(Effect.flip);
        expect(refused._tag).toBe("MemoryInvalid");

        // In use, the context stays; once its memories are deleted it may go, and with it their undo.
        const remove = web.contexts.delete({ params: { contextId: product.id } });
        expect(yield* Effect.flip(remove)).toEqual(
          new NamedContext.NamedContextInUse({ contextId: "acme-product", ruleIds: [], memories: 1 }),
        );
        yield* web.memories.delete({ params: { memoryId: saved.id }, payload: { version: 1 } });
        yield* remove;
        expect((yield* web.memories.list()).map(({ name }) => name)).toEqual(["api-only"]);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the memories of other places from a client that may not manage agx hub", () =>
      Effect.gen(function* () {
        const plain = yield* remembering("mem-far");
        const client = yield* TestServer.connect(plain.secret);
        yield* at(client, "/work/acme", "git@example.com:acme/api.git");
        const saved = yield* save(client, memory("private-to-acme"));
        yield* at(client, "/work/other", "git@example.com:other/app.git");

        expect(yield* callError(client, "hub_memory_search", { scope: "all" })).toContain("may manage agx hub");
        expect(yield* callError(client, "hub_memory_get", { ids: [saved.id] })).toContain("no memory");
        expect(
          yield* callError(client, "hub_memory_save", { id: saved.id, version: 1, body: "Overwritten" }),
        ).toContain("no memory");

        const clients = yield* Clients.Clients;
        yield* clients.update(plain.userId, plain.clientId, { manage: true });
        const managing = yield* TestServer.connect(plain.secret);
        expect(yield* found(managing)).toEqual([]);
        expect(yield* found(managing, { scope: "all" })).toEqual(["private-to-acme"]);
      }).pipe(Effect.scoped),
    );

    it.effect("saves without asking, but asks before global writes and deletions", () =>
      Effect.gen(function* () {
        const { secret, web } = yield* remembering("mem-ask");
        const questions: Array<string> = [];
        let approve = false;
        const client = yield* TestServer.connect(secret, {
          elicitation: (request) =>
            Effect.sync(() => {
              questions.push(request.message);
              return { action: "accept" as const, content: { approve } };
            }),
        });
        yield* at(client, "/work/acme");
        const local = yield* save(client, memory("local"));
        const second = yield* save(client, memory("second"));
        expect(questions).toEqual([]);

        // Declined: nothing is written or deleted.
        expect(yield* callError(client, "hub_memory_save", { ...memory("everywhere"), scope: "global" })).toContain(
          "declined",
        );
        expect(yield* callError(client, "hub_memory_save", { id: local.id, version: 1, scope: "global" })).toContain(
          "declined",
        );
        expect(yield* callError(client, "hub_memory_delete", { id: local.id, version: 1 })).toContain("declined");
        expect(questions).toHaveLength(3);
        expect((yield* web.memories.list()).map(({ name, place }) => [name, place._tag])).toEqual([
          ["local", "Project"],
          ["second", "Project"],
        ]);

        // A merge keeps what the memories said, so it does not ask.
        yield* client.callTool("hub_memory_apply", {
          message: "Merge",
          changes: [
            {
              op: "merge",
              memories: [
                { id: local.id, version: 1 },
                { id: second.id, version: 1 },
              ],
              ...memory("both"),
            },
          ],
        });
        expect(questions).toHaveLength(3);
        expect(yield* found(client)).toEqual(["both"]);

        approve = true;
        yield* client.callTool("hub_memory_save", { id: local.id, version: 2, scope: "global" });
        expect((yield* web.memories.list()).map(({ place }) => place._tag)).toEqual(["Global"]);
        yield* client.callTool("hub_memory_delete", { id: local.id, version: 3 });
        expect(yield* web.memories.list()).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("runs a change the person approves in the web app, for a client that may not manage agx hub", () =>
      Effect.gen(function* () {
        const { secret, web } = yield* remembering("mem-web-ask");
        const client = yield* TestServer.connect(secret);
        yield* at(client, "/work/acme");
        const asked = yield* client.callTool("hub_memory_save", { ...memory("everywhere"), scope: "global" });
        const { call_id: callId } = yield* decodePending(asked.structuredContent);
        expect(yield* web.memories.list()).toEqual([]);

        const [approval] = yield* web.approvals.list();
        yield* web.approvals.decide({
          params: { approvalId: approval?.id ?? Approval.ApprovalId.make("apv_none") },
          payload: { approve: true },
        });
        const waited = yield* client.callTool("hub_call_wait", { call_ids: [callId], timeout_seconds: 5 });
        expect(waited.structuredContent).toMatchObject({ calls: [{ status: "completed" }] });
        expect((yield* web.memories.list()).map(({ name, place }) => [name, place._tag])).toEqual([
          ["everywhere", "Global"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("applies a batch whole or not at all", () =>
      Effect.gen(function* () {
        const { secret, web } = yield* remembering("mem-batch");
        const client = yield* TestServer.connect(secret);
        yield* at(client, "/work/acme");
        const one = yield* save(client, memory("one"));
        const two = yield* save(client, memory("two"));
        yield* save(client, { id: one.id, version: 1, description: "Changed since" });

        const stale = yield* callError(client, "hub_memory_apply", {
          message: "Tidy",
          changes: [
            { op: "create", ...memory("three") },
            { op: "update", id: two.id, version: 1, body: "New text" },
            { op: "update", id: one.id, version: 1, body: "New text" },
          ],
        });
        expect(stale).toContain(`one (${one.id}) is at version 2`);

        const taken = yield* callError(client, "hub_memory_apply", {
          message: "Tidy",
          changes: [
            { op: "update", id: one.id, version: 2, body: "New text" },
            { op: "create", ...memory("two") },
          ],
        });
        expect(taken).toContain(two.id);
        expect((yield* web.memories.list()).map(({ name, version, body }) => [name, version, body])).toEqual(
          expect.arrayContaining([
            ["one", 2, "The text of one."],
            ["two", 1, "The text of two."],
          ]),
        );
        expect(yield* web.memories.list()).toHaveLength(2);
      }).pipe(Effect.scoped),
    );

    it.effect("finds memories by words in any form or misspelled, the name counting most", () =>
      Effect.gen(function* () {
        const { secret } = yield* remembering("mem-search");
        const client = yield* TestServer.connect(secret);
        yield* at(client, "/work/acme");
        yield* save(client, { ...memory("release"), body: "Wait for the database migration." });
        yield* save(client, memory("test-database"));
        yield* save(client, { ...memory("lockfile"), body: "Never edit pnpm-lock.yaml by hand." });
        yield* save(client, { ...memory("mova"), description: "Відповідати українською" });

        expect(yield* found(client, { query: "databases? data" })).toEqual(["test-database", "release"]);
        expect(yield* found(client, { query: "databases" })).toEqual(["test-database", "release"]);
        expect(yield* found(client, { query: "migrating" })).toEqual(["release"]);
        expect(yield* found(client, { query: "databse" })).toEqual(["test-database"]);
        expect(yield* found(client, { query: "lokfile" })).toEqual(["lockfile"]);
        expect(yield* found(client, { query: "yaml" })).toEqual(["lockfile"]);
        expect(yield* found(client, { query: "україн" })).toEqual(["mova"]);
        expect(yield* found(client, { query: "'); --" })).toEqual([]);
        expect(yield* found(client, { query: "nothing" })).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps why a memory was saved, through changes and merges", () =>
      Effect.gen(function* () {
        const { secret, web } = yield* remembering("mem-origin");
        const client = yield* TestServer.connect(secret);
        yield* at(client, "/work/acme");
        const a = yield* save(client, { ...memory("a"), origin: 'User: "never mock the database"' });
        const b = yield* save(client, { ...memory("b"), origin: "Mocked tests passed on a broken migration" });
        const c = yield* save(client, memory("c"));
        yield* save(client, { id: a.id, version: 1, body: "Reworded." });
        yield* client.callTool("hub_memory_apply", {
          message: "Merge",
          changes: [
            {
              op: "merge",
              memories: [
                { id: a.id, version: 2 },
                { id: b.id, version: 1 },
              ],
              ...memory("a"),
            },
          ],
        });
        const origins = new Map((yield* web.memories.list()).map(({ id, origin }) => [id, origin]));
        expect(origins.get(a.id)).toBe('User: "never mock the database"\n\nMocked tests passed on a broken migration');
        expect(origins.get(c.id)).toBeNull();
        const read = yield* client.callTool("hub_memory_get", { names: ["a"] });
        expect(read.structuredContent).toMatchObject({
          memories: [{ origin: expect.stringContaining("never mock the database") }],
        });
      }).pipe(Effect.scoped),
    );

    it.effect("undoes a batch, leaving what changed since", () =>
      Effect.gen(function* () {
        const { secret, web } = yield* remembering("mem-undo");
        const client = yield* TestServer.connect(secret);
        yield* at(client, "/work/acme");
        const a = yield* save(client, memory("a"));
        const b = yield* save(client, memory("b"));
        const c = yield* save(client, memory("c"));
        // The merged memory takes the name of the one that goes.
        yield* client.callTool("hub_memory_apply", {
          message: "Dream",
          changes: [
            {
              op: "merge",
              memories: [
                { id: a.id, version: 1 },
                { id: b.id, version: 1 },
              ],
              ...memory("b"),
            },
            { op: "update", id: c.id, version: 1, description: "By the dream" },
            { op: "create", ...memory("d") },
          ],
        });
        yield* save(client, { id: c.id, version: 2, description: "By hand" });

        const [batch] = (yield* web.memories.batches()).filter(({ message }) => message === "Dream");
        const undone = yield* web.memories.undo({ params: { batchId: batch?.id ?? Memory.BatchId.make("mba_none") } });
        expect(undone.skipped).toEqual(["c"]);
        expect(undone.restored.toSorted()).toEqual(["a", "b", "d"]);
        const left = yield* web.memories.list();
        expect(new Map(left.map(({ id, name, description }) => [id, [name, description]]))).toEqual(
          new Map([
            [a.id, ["a", "About a"]],
            [b.id, ["b", "About b"]],
            [c.id, ["c", "By hand"]],
          ]),
        );
      }).pipe(Effect.scoped),
    );

    it.effect("serves the dream skill and the catalog where it is on", () =>
      Effect.gen(function* () {
        const { secret } = yield* remembering("mem-dream");
        const client = yield* TestServer.connect(secret);
        yield* at(client, "/work/acme");
        yield* save(client, memory("test-database", "Integration tests need the database"));

        const again = yield* TestServer.connect(secret);
        expect(again.instructions).toContain("- [project] test-database: Integration tests need the database");
        expect(again.instructions).toContain("memory-dream");
        const skill = yield* again.callTool("hub_get_skill", { name: "memory-dream" });
        expect(skill.content[0]).toMatchObject({ text: expect.stringContaining("hub_memory_apply") });
        // Moving on answers the catalog of the new place.
        const moved = yield* at(again, "/work/other");
        expect(moved.structuredContent).toMatchObject({ memory: expect.not.stringContaining("test-database") });
        const back = yield* at(again, "/work/acme");
        expect(back.structuredContent).toMatchObject({ memory: expect.stringContaining("test-database") });
      }).pipe(Effect.scoped),
    );

    it.effect("goes with its client, and only its own person's clients take one", () =>
      Effect.gen(function* () {
        const { userId, clientId, web } = yield* remembering("mem-client");
        const stranger = yield* TestServer.harness("mem-client-stranger");
        const on = (id: typeof clientId) => Memory.Place.cases.Machine.make({ clientId: id });
        const content = { name: "x", description: "X", type: "user", body: "X", origin: null } as const;
        const refused = yield* web.memories
          .create({ payload: { ...content, place: on(stranger.clientId) } })
          .pipe(Effect.flip);
        expect(refused._tag).toBe("MemoryInvalid");
        yield* web.memories.create({ payload: { ...content, place: on(clientId) } });
        yield* web.memories.create({ payload: { ...content, place: Memory.Place.cases.Global.make({}) } });
        yield* (yield* Clients.Clients).remove(userId, clientId);
        expect((yield* web.memories.list()).map(({ place }) => place._tag)).toEqual(["Global"]);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "is kept after deletion until the retention passes, versions until they were replaced that long ago",
      () =>
        Effect.gen(function* () {
          const now = Date.UTC(2030, 0, 1);
          const day = Duration.toMillis(Duration.days(1));
          const { web } = yield* remembering("mem-clean");
          const place = Memory.Place.cases.Global.make({});
          const content = { description: "X", type: "user", body: "X", origin: null } as const;
          const update = { ...content, place, pinned: false };
          const kept = yield* web.memories.create({ payload: { ...content, name: "kept", place } });
          const gone = yield* web.memories.create({ payload: { ...content, name: "gone", place } });
          yield* web.memories.update({
            params: { memoryId: kept.id },
            payload: { ...update, name: "kept", version: 1 },
          });
          yield* web.memories.update({
            params: { memoryId: kept.id },
            payload: { ...update, name: "kept", version: 2 },
          });
          yield* web.memories.delete({ params: { memoryId: gone.id }, payload: { version: 1 } });
          const sql = yield* SqlClient.SqlClient;
          const ago = (days: number) => DateTime.toDateUtc(DateTime.makeUnsafe(now - days * day));
          // Version 1 was replaced 100 days ago; version 2, as old, only yesterday.
          yield* sql`UPDATE memory_versions SET created_at = ${ago(100)} WHERE version IN (1, 2)`;
          yield* sql`UPDATE memory_versions SET created_at = ${ago(1)} WHERE version = 3`;
          yield* sql`UPDATE memories SET deleted_at = ${ago(91)} WHERE id = ${gone.id}`;

          yield* TestClock.setTime(now);
          yield* (yield* makeCleanup(Cleanup.defaults)).runOnce;
          const versions = yield* web.memories.versions({ params: { memoryId: kept.id } });
          expect(versions.map(({ version }) => version)).toEqual([3, 2]);
          expect((yield* web.memories.versions({ params: { memoryId: gone.id } }).pipe(Effect.flip))._tag).toBe(
            "MemoryNotFound",
          );
        }).pipe(Effect.scoped),
    );
  });
});

/** The memories a catalog lists, in order. */
const names = (text: string) => [...text.matchAll(/^- \[\w+\] ([\w-]+):/gm)].map((match) => match[1]);

const onDay = (n: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, n)).pipe(DateTime.toUtc);

const entry = (name: string, place: Memory.Place, more: Partial<MemoryCatalog.Entry> = {}): MemoryCatalog.Entry => ({
  name,
  description: "d".repeat(100),
  place,
  pinned: false,
  changedAt: onDay(1),
  lastReadAt: null,
  ...more,
});

describe("the memory catalog", () => {
  const repo = Memory.Place.cases.Repo.make({ gitRemote: "example.com/acme/api" });
  const global = Memory.Place.cases.Global.make({});

  it("stays within its limit, counts the rest, and leaves room for every scope", () => {
    const entries = [
      ...Array.from({ length: 40 }, (_, index) => entry(`repo-${index}`, repo)),
      ...Array.from({ length: 40 }, (_, index) => entry(`global-${index}`, global)),
    ];
    const text = MemoryCatalog.render(entries, 1500);
    expect(text.length).toBeLessThanOrEqual(1500);
    const shown = names(text);
    expect(shown.some((name) => name?.startsWith("repo-"))).toBe(true);
    expect(shown.some((name) => name?.startsWith("global-"))).toBe(true);
    expect(text).toContain(`${80 - shown.length} more: hub_memory_search`);
  });

  it("gives a scope alone the whole room, pinned and last used memories first", () => {
    const entries = [
      ...Array.from({ length: 40 }, (_, index) => entry(`old-${index}`, global)),
      entry("read", global, { lastReadAt: onDay(20) }),
      entry("changed", global, { changedAt: onDay(10) }),
      entry("pinned", global, { pinned: true }),
    ];
    const shown = names(MemoryCatalog.render(entries, 1500));
    expect(shown.slice(0, 3)).toEqual(["pinned", "read", "changed"]);
    expect(shown.length).toBeGreaterThan(5);
  });

  it("takes at most three eighths of a small budget", () => {
    expect(MemoryCatalog.limitFor(4000)).toBe(1500);
    expect(MemoryCatalog.limitFor(2000)).toBe(750);
    expect(MemoryCatalog.limitFor(Number.POSITIVE_INFINITY)).toBe(4000);
  });
});
