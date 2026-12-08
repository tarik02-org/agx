import type { Team } from "@agx-hub/domain";
import { Bundle, Machine, Resource, Rule, Selection } from "@agx-hub/domain";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as ApiTokens from "../src/ApiTokens.ts";
import * as Configuration from "../src/Configuration.ts";
import * as CredentialStore from "../src/CredentialStore.ts";
import * as Machines from "../src/Machines.ts";
import * as Organizations from "../src/Organizations.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;
// SAFETY: as above.
const bid = (id: string) => id as Bundle.BundleId;

const R = (id: string) => Bundle.Item.cases.Resource.make({ resourceId: rid(id) });

const instructions = (id: string, content: string): Resource.CreateResource => ({
  id: rid(id),
  name: `Instructions ${id}`,
  description: "",
  spec: Resource.ResourceSpec.cases.Instructions.make({ content, order: 500 }),
});

const none = Selection.Context.cases.None.make({});
const selected = (selection: Selection.Selection) => selection.selected.map((entry) => entry.resource.id);

/** An owner of a fresh organization of their own. */
const seedOwner = Effect.fn("seedOwner")(function* (id: string) {
  const organizations = yield* Organizations.Organizations;
  const userId = yield* TestServer.seedUser(id, {
    organization: { id: `org-${id}`, name: `Org ${id}`, role: "owner" },
  });
  const membership = yield* organizations.membership(userId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
  return { userId, membership, member: { userId, membership } };
});

/** An addition of the targets, the organization's unless `owner` says whose. */
const addRule = (
  first: Bundle.Item,
  rest: ReadonlyArray<Bundle.Item>,
  { owner = Rule.Owner.cases.Org.make({}), mode = "default" }: { owner?: Rule.Owner; mode?: Rule.CascadeMode } = {},
): Rule.CreateRule => ({ owner, action: "add", targets: [first, ...rest], mode });

describe("deletion", () => {
  it.layer(TestServer.layerServices)((it) => {
    it.effect(
      "takes a deleted resource out of lists, selections, bundles and rules, and lets its ID be taken again",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const configuration = yield* Configuration.Configuration;
          const owner = yield* seedOwner("sd-resource");
          const organizationId = owner.membership.id;
          yield* configuration.createResourceAs(owner.member, instructions("notes", "Be brief"));
          yield* configuration.createResourceAs(owner.member, instructions("style", "Be kind"));
          yield* configuration.createBundle(owner.membership, {
            id: bid("base"),
            name: "Base",
            description: "",
            items: [R("notes"), R("style")],
          });
          yield* configuration.createRule(owner.membership, owner.userId, addRule(R("notes"), [R("style")]));
          const explain = configuration.explain(owner.membership, owner.userId, { machineId: null, context: none });
          expect(selected(yield* explain).toSorted()).toEqual(["notes", "style"]);

          yield* configuration.removeResourceAs(owner.member, rid("notes"));

          expect((yield* configuration.listResources(organizationId)).map((resource) => resource.id)).toEqual([
            "style",
          ]);
          expect((yield* configuration.getResource(organizationId, rid("notes")).pipe(Effect.flip))._tag).toBe(
            "ResourceNotFound",
          );
          const explained = yield* explain;
          expect(selected(explained)).toEqual(["style"]);
          expect([...explained.requestable, ...explained.excluded].some((entry) => entry.resource.id === "notes")).toBe(
            false,
          );
          expect((yield* configuration.listBundles(organizationId))[0]?.items).toEqual([R("style")]);
          const [rule] = yield* configuration.listRules(organizationId, owner.userId);
          expect(rule?.targets).toEqual([R("style")]);
          expect(yield* sql`SELECT count(*)::int AS count FROM rule_targets WHERE resource_id = 'notes'`).toEqual([
            { count: 0 },
          ]);

          // A resource created again under the ID is a new one: nothing of the deleted one names it.
          const again = yield* configuration.createResourceAs(owner.member, instructions("notes", "Be thorough"));
          expect(again.spec).toMatchObject({ content: "Be thorough" });
          expect(selected(yield* explain)).toEqual(["style"]);
          expect((yield* configuration.listBundles(organizationId))[0]?.items).toEqual([R("style")]);
          expect(yield* sql`SELECT count(*)::int AS count FROM resources WHERE id = 'notes'`).toEqual([{ count: 1 }]);
        }),
    );

    it.effect("drops a rule a deleted resource leaves without targets", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const configuration = yield* Configuration.Configuration;
        const owner = yield* seedOwner("sd-rules");
        yield* configuration.createResourceAs(owner.member, instructions("only", "Only"));
        yield* configuration.createResourceAs(owner.member, instructions("kept", "Kept"));
        yield* configuration.createResourceAs(owner.member, instructions("added", "Added"));
        const lonely = yield* configuration.createRule(owner.membership, owner.userId, addRule(R("only"), []));
        const shared = yield* configuration.createRule(
          owner.membership,
          owner.userId,
          addRule(R("only"), [R("kept")], { mode: "enforce" }),
        );

        yield* configuration.removeResourceAs(owner.member, rid("only"));
        const rules = yield* configuration.listRules(owner.membership.id, owner.userId);
        expect(rules.map((rule) => rule.id)).toEqual([shared.id]);
        expect(yield* sql`SELECT id FROM rules WHERE id = ${lonely.id}`).toEqual([]);

        yield* configuration.editRule(owner.membership, owner.userId, shared.id, { addTargets: [R("added")] });
        expect((yield* configuration.listRules(owner.membership.id, owner.userId))[0]?.targets).toEqual([
          R("kept"),
          R("added"),
        ]);
        expect(yield* sql`SELECT resource_id FROM rule_targets WHERE rule_id = ${shared.id} ORDER BY position`).toEqual(
          [{ resource_id: "kept" }, { resource_id: "added" }],
        );
      }),
    );

    it.effect("stops a deleted machine's credentials authenticating, and frees its name", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const machines = yield* Machines.Machines;
        const tokens = yield* ApiTokens.ApiTokens;
        const owner = yield* seedOwner("sd-machine");
        const laptop = yield* machines.create(owner.userId, "Laptop", owner.membership.id);
        const token = yield* tokens.create(
          owner.userId,
          {
            name: "agent",
            machine: Machine.MachineChoice.cases.Existing.make({ machineId: laptop.id }),
            access: "read",
            toolLoading: "native",
          },
          owner.membership.id,
        );
        expect(Option.isSome(yield* tokens.authenticate(token.secret))).toBe(true);

        yield* machines.remove(owner.userId, laptop.id);
        expect(yield* tokens.authenticate(token.secret)).toEqual(Option.none());
        expect(yield* tokens.list(owner.userId)).toEqual([]);
        expect((yield* machines.get(owner.userId, laptop.id).pipe(Effect.flip))._tag).toBe("MachineNotFound");

        const another = yield* machines.create(owner.userId, "Laptop", owner.membership.id);
        expect(another.id).not.toBe(laptop.id);
        yield* machines.remove(owner.userId, another.id);
        expect(yield* machines.list(owner.userId)).toEqual([]);
        expect(yield* sql`SELECT count(*)::int AS count FROM api_tokens WHERE user_id = ${owner.userId}`).toEqual([
          { count: 0 },
        ]);
      }),
    );

    it.effect("deletes a team with its rules, memberships and shared credentials", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const store = yield* CredentialStore.make().pipe(Effect.provide(SecureRandom.layerWebCrypto));
        const owner = yield* seedOwner("sd-team");
        const organizationId = owner.membership.id;
        yield* sql`
          INSERT INTO teams (id, name, organization_id, member_count, created_at, updated_at)
          VALUES ('sd-team-backend', 'Backend', ${organizationId}, 1, now(), now())
        `;
        yield* sql`
          INSERT INTO team_members (id, team_id, user_id, created_at)
          VALUES ('sd-team-backend-owner', 'sd-team-backend', ${owner.userId}, now())
        `;
        // SAFETY: the team inserted above.
        const teamId = "sd-team-backend" as Team.TeamId;
        yield* configuration.createResourceAs(owner.member, instructions("team-notes", "For the team"));
        yield* configuration.createRule(
          owner.membership,
          owner.userId,
          addRule(R("team-notes"), [], { owner: Rule.Owner.cases.Team.make({ teamId }) }),
        );
        yield* sql`
          INSERT INTO upstream_credentials (id, organization_id, owner, team_id, name, kind, sealed)
          VALUES ('crd_team', ${organizationId}, 'Team', ${teamId}, 'Team token', 'none', '\\x00')
        `;
        const explain = configuration.explain(owner.membership, owner.userId, { machineId: null, context: none });
        expect(selected(yield* explain)).toEqual(["team-notes"]);
        const visible = store.findVisible({ organizationId, userId: owner.userId });
        expect((yield* visible).map((row) => row.id)).toEqual(["crd_team"]);

        yield* configuration.removeTeam(organizationId, teamId);

        expect(selected(yield* explain)).toEqual([]);
        expect(yield* visible).toEqual([]);
        expect(yield* organizations.teams(organizationId)).toEqual([]);
        expect(yield* organizations.teamsOf(organizationId, owner.userId)).toEqual([]);
        expect((yield* configuration.removeTeam(organizationId, teamId).pipe(Effect.flip))._tag).toBe("TeamNotFound");
        expect(yield* sql`SELECT count(*)::int AS count FROM team_members WHERE team_id = ${teamId}`).toEqual([
          { count: 0 },
        ]);
        expect(yield* sql`SELECT count(*)::int AS count FROM upstream_credentials WHERE id = 'crd_team'`).toEqual([
          { count: 0 },
        ]);
      }),
    );
  });
});
