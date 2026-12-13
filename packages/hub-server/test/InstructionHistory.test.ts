import * as Bundle from "@agx-hub/domain/Bundle";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Configuration from "../src/Configuration.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

const signedIn = (userId: Session.UserId) =>
  Effect.gen(function* () {
    const cookie = yield* TestServer.signIn(userId);
    return yield* HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    });
  });

const instructionsSpec = (content: string, order = Resource.defaultInstructionsOrder) =>
  Resource.ResourceSpec.cases.Instructions.make({ content, order });

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
  );

describe("instruction history", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("records initial and subsequent versions, skips tag-only edits, and rolls back non-destructively", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const owner = yield* TestServer.harness("ih-owner", {
          organization: { id: "org-ih-main", name: "IH Main", role: "owner" },
        });
        const api = yield* signedIn(owner.userId);
        const resourceId = rid("style-guide");

        yield* api.resources.create({
          payload: {
            id: resourceId,
            name: "Style guide",
            description: "First draft",
            spec: instructionsSpec("Keep answers short.", 200),
            labels: ["work"],
            message: "Initial style guide",
          },
        });
        // Enable it for the owner so `/mcp` serves its instructions.
        yield* configuration.createRule(owner.membership, owner.userId, {
          name: "Enable style guide",
          owner: Rule.Owner.cases.Org.make({}),
          on: [Bundle.Item.cases.Resource.make({ resourceId })],
          mode: "default",
        });

        const initial = yield* api.resources.history({ params: { resourceId } });
        expect(initial.resourceId).toBe(resourceId);
        expect(initial.entries).toHaveLength(1);
        expect(initial.entries[0]).toMatchObject({
          version: 1,
          name: "Style guide",
          description: "First draft",
          content: "Keep answers short.",
          order: 200,
          author: { id: owner.userId, name: `User ${owner.userId}` },
          message: "Initial style guide",
          current: true,
        });

        // Tag-only edit without a message does not create a duplicate version.
        yield* api.resources.update({
          params: { resourceId },
          payload: {
            name: "Style guide",
            description: "First draft",
            spec: instructionsSpec("Keep answers short.", 200),
            labels: ["work", "team"],
          },
        });
        expect((yield* api.resources.history({ params: { resourceId } })).entries).toHaveLength(1);

        // Content and order update records v2.
        yield* api.resources.update({
          params: { resourceId },
          payload: {
            name: "Style guide",
            description: "Expanded",
            spec: instructionsSpec("Keep answers short and cite files.", 100),
            labels: ["work", "team"],
            message: "Require file citations",
          },
        });

        const afterEdit = yield* api.resources.history({ params: { resourceId } });
        expect(afterEdit.entries.map((entry) => ({ version: entry.version, current: entry.current }))).toEqual([
          { version: 2, current: true },
          { version: 1, current: false },
        ]);
        expect(afterEdit.entries[0]).toMatchObject({
          version: 2,
          description: "Expanded",
          content: "Keep answers short and cite files.",
          order: 100,
          message: "Require file citations",
        });

        // Confirm `/mcp` serves v2 before rollback.
        const beforeRollback = yield* Effect.scoped(
          Effect.map(TestServer.connect(owner.secret), (client) => client.instructions),
        );
        expect(beforeRollback).toContain("Keep answers short and cite files.");

        // Roll back to v1: saves v3 matching v1 and updates the served resource.
        const rolled = yield* api.resources.rollback({
          params: { resourceId },
          payload: { version: 1 },
        });
        expect(rolled.description).toBe("First draft");
        expect(rolled.spec).toEqual(instructionsSpec("Keep answers short.", 200));

        const afterRollback = yield* api.resources.history({ params: { resourceId } });
        expect(afterRollback.entries.map((entry) => entry.version)).toEqual([3, 2, 1]);
        expect(afterRollback.entries[0]).toMatchObject({
          version: 3,
          name: "Style guide",
          description: "First draft",
          content: "Keep answers short.",
          order: 200,
          message: "Rolled back to v1",
          current: true,
        });
        expect(afterRollback.entries[1]?.current).toBe(false);

        // `/mcp` serves the rolled-back content immediately.
        const servedAfterRollback = yield* Effect.scoped(
          Effect.map(TestServer.connect(owner.secret), (client) => client.instructions),
        );
        expect(servedAfterRollback).toContain("Keep answers short.");
        expect(servedAfterRollback).not.toContain("cite files");

        // Roll back with a custom message records that message.
        yield* api.resources.rollback({
          params: { resourceId },
          payload: { version: 2, message: "Restore citations requirement" },
        });
        const afterCustom = yield* api.resources.history({ params: { resourceId } });
        expect(afterCustom.entries[0]).toMatchObject({
          version: 4,
          content: "Keep answers short and cite files.",
          message: "Restore citations requirement",
          current: true,
        });
      }),
    );

    it.effect("starts fresh history after deleting and recreating a resource with the same ID", () =>
      Effect.gen(function* () {
        const ownerId = yield* TestServer.seedUser("ih-recreate", {
          organization: { id: "org-ih-recreate", name: "IH Recreate", role: "owner" },
        });
        const api = yield* signedIn(ownerId);
        const resourceId = rid("reusable-notes");

        yield* api.resources.create({
          payload: {
            id: resourceId,
            name: "Old notes",
            description: "",
            spec: instructionsSpec("Old v1"),
          },
        });
        yield* api.resources.update({
          params: { resourceId },
          payload: { name: "Old notes", description: "", spec: instructionsSpec("Old v2") },
        });
        expect((yield* api.resources.history({ params: { resourceId } })).entries).toHaveLength(2);

        yield* api.resources.delete({ params: { resourceId } });
        expect(yield* tagOf(api.resources.history({ params: { resourceId } }))).toBe("ResourceNotFound");

        yield* api.resources.create({
          payload: {
            id: resourceId,
            name: "New notes",
            description: "",
            spec: instructionsSpec("Fresh v1"),
          },
        });
        const fresh = yield* api.resources.history({ params: { resourceId } });
        expect(fresh.entries).toHaveLength(1);
        expect(fresh.entries[0]).toMatchObject({
          version: 1,
          name: "New notes",
          content: "Fresh v1",
          current: true,
        });
      }),
    );

    it.effect("enforces resource kind, missing version errors, and member permissions", () =>
      Effect.gen(function* () {
        const org = { id: "org-ih-perms", name: "IH Perms", role: "owner" } as const;
        const ownerId = yield* TestServer.seedUser("ih-perm-owner", { organization: org });
        const aliceId = yield* TestServer.seedUser("ih-perm-alice", {
          organization: { id: org.id, name: org.name, role: "member" },
        });
        const bobId = yield* TestServer.seedUser("ih-perm-bob", {
          organization: { id: org.id, name: org.name, role: "member" },
        });
        const ownerApi = yield* signedIn(ownerId);
        const aliceApi = yield* signedIn(aliceId);
        const bobApi = yield* signedIn(bobId);

        // Non-instructions resource rejects history and rollback.
        const promptId = rid("review-prompt");
        yield* ownerApi.resources.create({
          payload: {
            id: promptId,
            name: "Review prompt",
            description: "",
            spec: Resource.ResourceSpec.cases.Prompt.make({ arguments: [], template: "Review this." }),
          },
        });
        expect(yield* tagOf(ownerApi.resources.history({ params: { resourceId: promptId } }))).toBe("InvalidRequest");
        expect(
          yield* tagOf(ownerApi.resources.rollback({ params: { resourceId: promptId }, payload: { version: 1 } })),
        ).toBe("InvalidRequest");

        // Organization instructions: member can read history, cannot roll back; unknown version returns 404.
        const orgInstId = rid("org-guide");
        yield* ownerApi.resources.create({
          payload: {
            id: orgInstId,
            name: "Org guide",
            description: "",
            spec: instructionsSpec("Org v1"),
          },
        });
        expect(
          yield* tagOf(ownerApi.resources.rollback({ params: { resourceId: orgInstId }, payload: { version: 99 } })),
        ).toBe("InstructionVersionNotFound");
        expect((yield* aliceApi.resources.history({ params: { resourceId: orgInstId } })).entries).toHaveLength(1);
        expect(
          yield* tagOf(aliceApi.resources.rollback({ params: { resourceId: orgInstId }, payload: { version: 1 } })),
        ).toBe("Forbidden");

        // Personal instructions: owner of the personal resource can view and roll back; another member cannot see it.
        const aliceInstId = rid("alice-notes");
        yield* aliceApi.resources.create({
          payload: {
            id: aliceInstId,
            name: "Alice notes",
            description: "",
            spec: instructionsSpec("Alice v1"),
            personal: true,
          },
        });
        yield* aliceApi.resources.update({
          params: { resourceId: aliceInstId },
          payload: { name: "Alice notes", description: "", spec: instructionsSpec("Alice v2") },
        });
        expect(yield* tagOf(bobApi.resources.history({ params: { resourceId: aliceInstId } }))).toBe(
          "ResourceNotFound",
        );
        const aliceRolled = yield* aliceApi.resources.rollback({
          params: { resourceId: aliceInstId },
          payload: { version: 1 },
        });
        expect(aliceRolled.spec).toMatchObject({ content: "Alice v1" });
      }),
    );
  });
});
