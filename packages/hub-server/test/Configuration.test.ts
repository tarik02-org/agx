import type * as Team from "@agx-hub/domain/Team";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import * as Session from "@agx-hub/domain/Session";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Configuration from "../src/Configuration.ts";
import * as Clients from "../src/Clients.ts";
import * as Organizations from "../src/Organizations.ts";
import * as SelectionEngine from "../src/SelectionEngine.ts";
import * as MemberAccess from "../src/MemberAccess.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;
// SAFETY: test fixtures; the IDs are valid slugs.
const bid = (id: string) => id as Bundle.BundleId;

const R = (id: string) => Bundle.Item.cases.Resource.make({ resourceId: rid(id) });
const B = (id: string) => Bundle.Item.cases.Bundle.make({ bundleId: bid(id) });

const server = (
  id: string,
  ownership: Pick<Resource.CreateResource, "personal" | "draft" | "labels"> = {},
): Resource.CreateResource => ({
  ...ownership,
  id: rid(id),
  name: `Server ${id}`,
  description: "",
  spec: Resource.ResourceSpec.cases.McpServer.make({
    url: `https://${id}.example/mcp`,
    auth: [Resource.McpAuthMethod.cases.None.make({})],
    policy: Resource.defaultPolicy,
  }),
});

const instructionsLabeled = (id: string, labels: ReadonlyArray<string>): Resource.CreateResource => ({
  id: rid(id),
  name: `Instructions ${id}`,
  description: "",
  spec: Resource.ResourceSpec.cases.Instructions.make({ content: "be nice", order: 500 }),
  labels,
});

const instructions = (id: string, content: string, order = 500): Resource.CreateResource => ({
  id: rid(id),
  name: `Instructions ${id}`,
  description: "",
  spec: Resource.ResourceSpec.cases.Instructions.make({ content, order }),
});

/** A user in a fresh organization of their own, with their membership. */
const seedMember = Effect.fn("seedMember")(function* (id: string, role: Session.Role = "owner") {
  const organizations = yield* Organizations.Organizations;
  const userId = yield* TestServer.seedUser(id, { organization: { id: `org-${id}`, name: `Org ${id}`, role } });
  const membership = yield* organizations.membership(userId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
  return { userId, membership, member: { userId, membership } satisfies MemberAccess.Member };
});

/** Adds a member to an existing organization. */
const seedColleague = Effect.fn("seedColleague")(function* (
  id: string,
  organization: Session.Membership,
  role: Session.Role,
) {
  const organizations = yield* Organizations.Organizations;
  const userId = yield* TestServer.seedUser(id, {
    organization: { id: organization.id, name: organization.name, role },
  });
  const membership = yield* organizations.membership(userId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
  return { userId, membership, member: { userId, membership } satisfies MemberAccess.Member };
});

const seedTeam = Effect.fn("seedTeam")(function* (
  id: string,
  organizationId: Session.OrganizationId,
  name: string,
  members: ReadonlyArray<Session.UserId>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO teams (id, name, organization_id, member_count, created_at, updated_at)
    VALUES (${id}, ${name}, ${organizationId}, ${members.length}, now(), now())
  `;
  for (const userId of members) {
    yield* sql`
      INSERT INTO team_members (id, team_id, user_id, created_at) VALUES (${`${id}-${userId}`}, ${id}, ${userId}, now())
    `;
  }
  // SAFETY: the row inserted above has this ID.
  return id as Team.TeamId;
});

const resourceIds = (targets: ReadonlyArray<Bundle.Item>) =>
  targets.flatMap((target) => (Bundle.Item.guards.Resource(target) ? [target.resourceId] : []));
const ids = (selection: Selection.Selection) => selection.selected.map((entry) => entry.resource.id);

/** Whose a rule is and when it applies. */
interface Scope {
  readonly owner: Rule.Owner;
  readonly when: Rule.Conditions;
}
const orgScope: Scope = { owner: Rule.Owner.cases.Org.make({}), when: {} };
const userScope: Scope = { owner: Rule.Owner.cases.User.make({}), when: {} };
const scope = {
  org: orgScope,
  user: userScope,
  team: (teamId: Team.TeamId): Scope => ({ owner: Rule.Owner.cases.Team.make({ teamId }), when: {} }),
  /** On the client of this slug: its `client:<slug>` signal. */
  client: (slug: string): Scope => ({
    owner: Rule.Owner.cases.User.make({}),
    when: { signals: [`client:${slug}`] },
  }),
  when: (when: Rule.Conditions, owner: Rule.Owner = Rule.Owner.cases.User.make({})): Scope => ({
    owner,
    when,
  }),
};

let ruleCounter = 0;
const ruleOf = (where: Scope, action: Rule.Action, target: Bundle.Item, mode: Rule.CascadeMode = "default") => {
  ruleCounter += 1;
  return { name: `Rule ${ruleCounter}`, ...where, [Rule.listOf[action]]: [target], mode } satisfies Rule.CreateRule;
};

/** The tag of the error `effect` fails with. */
const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
  );

describe("Configuration", () => {
  it.layer(TestServer.layerServices)((it) => {
    describe("personal resources", () => {
      it.effect("serve only their owner, drafts nobody, and stay out of others' rules and bundles", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const owner = yield* seedMember("pr-owner");
          const mia = yield* seedColleague("pr-mia", owner.membership, "member");
          const noah = yield* seedColleague("pr-noah", owner.membership, "member");
          const mine = yield* TestServer.createResource(
            owner.membership.id,
            server("mine", { personal: true }),
            mia.userId,
          );
          expect(mine).toMatchObject({ ownerId: mia.userId, draft: false });
          const draft = yield* TestServer.createResource(
            owner.membership.id,
            server("half-done", { draft: true }),
            mia.userId,
          );
          expect(draft.draft).toBe(true);

          expect(MemberAccess.visibleTo(mine, mia.userId, false)).toBe(true);
          expect(MemberAccess.visibleTo(mine, noah.userId, false)).toBe(false);
          expect(MemberAccess.visibleTo(mine, owner.userId, true)).toBe(true);
          expect(MemberAccess.visibleTo(draft, owner.userId, true)).toBe(false);
          expect(MemberAccess.mayChange(mine, mia.userId, false)).toBe(true);
          expect(MemberAccess.mayChange(mine, noah.userId, false)).toBe(false);

          const forMia = (target: string) =>
            configuration.createRule(mia.membership, mia.userId, ruleOf(scope.user, "add", R(target)));
          yield* forMia("mine");
          yield* forMia("half-done");
          const context = Selection.Context.cases.None.make({});
          expect(ids(yield* configuration.resolve(owner.membership.id, mia.userId, null, context, []))).toEqual([
            "mine",
          ]);

          // Nobody else assigns it: not to themselves, not to the organization. Who sees it is told why.
          expect(
            yield* tagOf(configuration.createRule(noah.membership, noah.userId, ruleOf(scope.user, "add", R("mine")))),
          ).toBe("ResourceNotFound");
          const another = new Session.InvalidRequest({
            message:
              "mine is another member's personal resource: org and team rules name only the organization's " +
              "resources, and a person's rule also that person's own",
          });
          expect(
            yield* Effect.flip(
              configuration.createRule(owner.membership, owner.userId, ruleOf(scope.org, "add", R("mine"))),
            ),
          ).toEqual(another);
          expect(
            yield* Effect.flip(
              configuration.createRule(owner.membership, owner.userId, {
                ...ruleOf(scope.user, "add", R("mine")),
                userId: noah.userId,
              }),
            ),
          ).toEqual(another);
          // An owner or admin assigns it to its owner.
          yield* configuration.createRule(owner.membership, owner.userId, {
            ...ruleOf(scope.when({ signals: ["harness:codex"] }), "add", R("mine")),
            userId: mia.userId,
          });
          expect(
            yield* tagOf(
              configuration.createBundle(owner.member, {
                id: bid("with-mine"),
                name: "With mine",
                description: "",
                items: [R("mine")],
              }),
            ),
          ).toBe("ResourceNotFound");
        }),
      );

      it.effect("finish as their owner's, or become the organization's when an admin shares them", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const owner = yield* seedMember("sh-owner");
          const mia = yield* seedColleague("sh-mia", owner.membership, "member");
          const noah = yield* seedColleague("sh-noah", owner.membership, "member");
          const teamId = yield* seedTeam("sh-team", owner.membership.id, "Platform", [noah.userId]);
          yield* TestServer.createResource(owner.membership.id, server("tool", { draft: true }), mia.userId);
          const context = Selection.Context.cases.None.make({});

          const kept = yield* configuration.shareResource(
            mia.membership,
            mia.userId,
            rid("tool"),
            Resource.ShareResource.cases.Me.make({}),
          );
          expect(kept).toMatchObject({ ownerId: mia.userId, draft: false });
          expect(ids(yield* configuration.resolve(owner.membership.id, mia.userId, null, context, []))).toEqual([
            "tool",
          ]);

          // A member shares nothing with others; a stranger does not even see it.
          expect(
            yield* tagOf(
              configuration.shareResource(
                mia.membership,
                mia.userId,
                rid("tool"),
                Resource.ShareResource.cases.Org.make({ mode: "default" }),
              ),
            ),
          ).toBe("Forbidden");
          expect(
            yield* tagOf(
              configuration.shareResource(
                noah.membership,
                noah.userId,
                rid("tool"),
                Resource.ShareResource.cases.Me.make({}),
              ),
            ),
          ).toBe("ResourceNotFound");

          const shared = yield* configuration.shareResource(
            owner.membership,
            owner.userId,
            rid("tool"),
            Resource.ShareResource.cases.Team.make({ teamId, mode: "enforce" }),
          );
          expect(shared).toMatchObject({ ownerId: null, draft: false });
          const forNoah = yield* configuration.resolve(owner.membership.id, noah.userId, null, context, []);
          expect(ids(forNoah)).toEqual(["tool"]);
          expect(forNoah.selected[0]?.steps.at(-1)?.outcome).toBe("enforced");
          // Sharing again with another mode changes the team's assignment instead of adding one.
          yield* configuration.shareResource(
            owner.membership,
            owner.userId,
            rid("tool"),
            Resource.ShareResource.cases.Team.make({ teamId, mode: "optional" }),
          );
          const teamRules = (yield* configuration.listRules(owner.membership.id, owner.userId)).filter((rule) =>
            Rule.Owner.guards.Team(rule.owner),
          );
          expect(teamRules.map((rule) => rule.mode)).toEqual(["optional"]);
        }),
      );
    });

    describe("labels", () => {
      it.effect("keeps people's labels, adds agx hub's, and lets rules and bundles select by label", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const sql = yield* SqlClient.SqlClient;
          const owner = yield* seedMember("tg-owner");
          const orgId = owner.membership.id;
          const created = yield* TestServer.createResource(orgId, server("github", { labels: ["work", "code"] }), null);
          expect(created).toMatchObject({ labels: ["work", "code"], autoLabels: ["host:github.example"] });
          // An update without labels keeps them.
          const renamed = yield* TestServer.updateResource(orgId, rid("github"), {
            name: "GitHub",
            description: "",
            spec: created.spec,
          });
          expect(renamed.labels).toEqual(["work", "code"]);

          yield* sql`
            INSERT INTO skill_sources (organization_id, id, kind, name, repository_url, policy, ref)
            VALUES (${orgId}, 'mp', 'git', 'Acme skills', 'https://github.com/acme/skills.git', 'branch', 'main')
          `;
          const imported = yield* TestServer.createResource(
            orgId,
            {
              id: rid("tdd"),
              name: "TDD",
              description: "",
              spec: Resource.ResourceSpec.cases.Skill.make({ sourceId: "mp", skillName: "tdd", servedName: "tdd" }),
            },
            null,
          );
          expect(imported.autoLabels).toEqual(["repo:acme/skills"]);

          const context = Selection.Context.cases.None.make({});
          yield* configuration.createRule(
            owner.membership,
            owner.userId,
            ruleOf(scope.user, "add", Bundle.Item.cases.Label.make({ label: "repo:acme/skills" })),
          );
          expect(ids(yield* configuration.resolve(orgId, owner.userId, null, context, []))).toEqual(["tdd"]);
          yield* configuration.createBundle(owner.member, {
            id: bid("work-stuff"),
            name: "Work stuff",
            description: "",
            items: [Bundle.Item.cases.Label.make({ label: "work" })],
          });
          yield* configuration.createRule(owner.membership, owner.userId, ruleOf(scope.org, "add", B("work-stuff")));
          // A resource labeled after the rules is selected too.
          yield* TestServer.createResource(orgId, instructionsLabeled("style", ["work"]), null);
          const selection = yield* configuration.resolve(orgId, owner.userId, null, context, []);
          expect(ids(selection)).toEqual(["github", "tdd", "style"]);
          expect(selection.selected.find((entry) => entry.resource.id === "style")?.steps[0]).toMatchObject({
            via: ["work-stuff"],
            label: "work",
          });
          expect(
            (yield* configuration.listRules(orgId, owner.userId)).flatMap((rule) => rule.on.map((t) => t._tag)),
          ).toEqual(["Label", "Bundle"]);
        }),
      );
    });

    describe("resources", () => {
      it.effect("creates, lists, updates and deletes resources, with IDs unique per organization", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const { membership } = yield* seedMember("res-a");
          const other = yield* seedMember("res-b");

          const created = yield* TestServer.createResource(membership.id, server("github"), null);
          expect(created).toMatchObject({ id: "github", name: "Server github", spec: server("github").spec });
          // the same ID in another organization is fine; twice in one is not
          yield* TestServer.createResource(other.membership.id, server("github"), null);
          const taken = yield* TestServer.createResource(membership.id, server("github"), null).pipe(Effect.flip);
          expect(taken._tag).toBe("ResourceIdTaken");

          const updated = yield* TestServer.updateResource(membership.id, rid("github"), {
            name: "GitHub",
            description: "Issues and PRs",
            spec: Resource.ResourceSpec.cases.McpServer.make({
              url: "https://api.github.example/mcp",
              auth: [Resource.McpAuthMethod.cases.Bearer.make({})],
              policy: Resource.defaultPolicy,
            }),
          });
          expect(updated).toMatchObject({ name: "GitHub", spec: { url: "https://api.github.example/mcp" } });

          const changedKind = yield* TestServer.updateResource(
            membership.id,
            rid("github"),
            instructions("github", "x"),
          ).pipe(Effect.flip);
          expect(changedKind).toBeInstanceOf(Resource.ResourceKindChanged);
          expect(changedKind).toMatchObject({ kind: "mcp_server" });

          yield* TestServer.removeResource(membership.id, rid("github"));
          expect(yield* configuration.listResources(membership.id)).toEqual([]);
          expect((yield* configuration.listResources(other.membership.id)).map((found) => found.id)).toEqual([
            "github",
          ]);
          expect((yield* TestServer.removeResource(membership.id, rid("github")).pipe(Effect.flip))._tag).toBe(
            "ResourceNotFound",
          );
        }),
      );
    });

    describe("bundles", () => {
      it.effect("stores ordered items, nested bundles included", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const { membership, member } = yield* seedMember("bun-a");
          yield* TestServer.createResource(membership.id, server("github"), null);
          yield* TestServer.createResource(membership.id, server("jira"), null);
          yield* configuration.createBundle(member, {
            id: bid("base"),
            name: "Base",
            description: "",
            items: [R("jira"), R("github")],
          });
          const web = yield* configuration.createBundle(member, {
            id: bid("web"),
            name: "Web",
            description: "",
            items: [B("base"), R("github")],
          });
          expect(web.items).toEqual([B("base"), R("github")]);

          const updated = yield* configuration.updateBundle(member, bid("base"), {
            name: "Base 2",
            description: "d",
            items: [R("github")],
          });
          expect(updated).toMatchObject({ name: "Base 2", items: [R("github")] });

          // deleting a resource drops it from the bundles that held it
          yield* TestServer.removeResource(membership.id, rid("github"));
          const bundles = yield* configuration.listBundles(membership.id);
          expect(bundles.map((bundle) => [bundle.id, bundle.items] as const)).toEqual([
            ["base", []],
            ["web", [B("base")]],
          ]);
        }),
      );

      it.effect("refuses cycles, missing items and taken IDs", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const { membership, member } = yield* seedMember("bun-b");
          const make = (id: string, items: ReadonlyArray<Bundle.Item>) =>
            configuration.createBundle(member, { id: bid(id), name: id, description: "", items });
          const update = (id: string, items: ReadonlyArray<Bundle.Item>) =>
            configuration.updateBundle(member, bid(id), { name: id, description: "", items });

          yield* make("a", []);
          yield* make("b", [B("a")]);
          yield* make("c", [B("b")]);

          const self = yield* update("a", [B("a")]).pipe(Effect.flip);
          expect(self).toBeInstanceOf(Bundle.BundleCycle);
          expect(self).toMatchObject({ path: ["a", "a"] });
          const indirect = yield* update("a", [B("c")]).pipe(Effect.flip);
          expect(indirect).toMatchObject({ path: ["a", "c", "b", "a"] });
          expect(indirect.message).toBe("Bundles may not include themselves: a → c → b → a");
          // a refused update leaves the bundle as it was
          expect((yield* configuration.listBundles(membership.id)).find((bundle) => bundle.id === "a")?.items).toEqual(
            [],
          );

          expect((yield* make("d", [R("missing")]).pipe(Effect.flip))._tag).toBe("ResourceNotFound");
          expect((yield* make("e", [B("missing")]).pipe(Effect.flip))._tag).toBe("BundleNotFound");
          // the failed creations rolled back
          expect((yield* configuration.listBundles(membership.id)).map((bundle) => bundle.id)).toEqual(["a", "b", "c"]);
          expect((yield* make("a", []).pipe(Effect.flip))._tag).toBe("BundleIdTaken");
        }),
      );
    });

    describe("rules", () => {
      it.effect("checks levels, modes and permissions", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("rul-owner");
          const member = yield* seedColleague("rul-member", owner.membership, "member");
          const stranger = yield* seedMember("rul-stranger");
          yield* TestServer.createResource(owner.membership.id, server("github"), null);
          const team = yield* seedTeam("team-rul", owner.membership.id, "Platform", [member.userId]);
          const strangerTeam = yield* seedTeam("team-rul-x", stranger.membership.id, "Elsewhere", []);
          const memberLaptop = yield* clients.create(member.userId, { name: "laptop" }, member.membership.id);

          const org = scope.org;
          const create = (who: typeof owner, request: Rule.CreateRule) =>
            configuration.createRule(who.membership, who.userId, request).pipe(
              Effect.flip,
              Effect.map((e) => e._tag),
            );

          expect(yield* create(member, ruleOf(org, "add", R("github")))).toBe("Forbidden");
          expect(yield* create(member, ruleOf(scope.team(team), "add", R("github")))).toBe("Forbidden");
          expect(yield* create(owner, ruleOf(scope.user, "add", R("github"), "enforce"))).toBe("InvalidRequest");
          expect(yield* create(owner, ruleOf(org, "remove", R("github"), "optional"))).toBe("InvalidRequest");
          expect(yield* create(owner, ruleOf(scope.team(strangerTeam), "add", R("github")))).toBe("TeamNotFound");
          // signal conditions are kept each once, sorted
          const bySignal = yield* configuration.createRule(
            owner.membership,
            owner.userId,
            ruleOf(scope.when({ signals: ["server", "server", "harness:codex"] }, org.owner), "add", R("github")),
          );
          expect(bySignal.when).toEqual({ signals: ["harness:codex", "server"] });
          yield* configuration.removeRule(owner.membership, owner.userId, bySignal.id);
          expect(yield* create(owner, ruleOf(org, "add", R("nope")))).toBe("ResourceNotFound");
          expect(yield* create(owner, ruleOf(org, "add", B("nope")))).toBe("BundleNotFound");

          const enforced = yield* configuration.createRule(
            owner.membership,
            owner.userId,
            ruleOf(scope.team(team), "add", R("github"), "enforce"),
          );
          expect(enforced).toMatchObject({
            ...scope.team(team),
            mode: "enforce",
            on: [R("github")],
          });
          const mine = yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(scope.client(memberLaptop.slug), "remove", R("github")),
          );
          const context = yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(scope.when({ gitRemote: ["github.com/acme/*"] }), "add", R("github")),
          );
          expect(context.when).toEqual({ gitRemote: ["github.com/acme/*"] });
          const ownersOwn = yield* configuration.createRule(
            owner.membership,
            owner.userId,
            ruleOf(scope.user, "add", R("github")),
          );

          // each user sees the org-wide rules and their own, in creation order
          const visible = (who: typeof owner) =>
            Effect.map(configuration.listRules(who.membership.id, who.userId), (rules) => rules.map((rule) => rule.id));
          expect(yield* visible(member)).toEqual([enforced.id, mine.id, context.id]);
          expect(yield* visible(owner)).toEqual([enforced.id, ownersOwn.id]);

          // members delete their own rules only; another user's rules are not found
          expect(
            (yield* configuration.removeRule(member.membership, member.userId, enforced.id).pipe(Effect.flip))._tag,
          ).toBe("Forbidden");
          expect(
            (yield* configuration.removeRule(member.membership, member.userId, ownersOwn.id).pipe(Effect.flip))._tag,
          ).toBe("RuleNotFound");
          yield* configuration.removeRule(member.membership, member.userId, mine.id);
          yield* configuration.removeRule(owner.membership, owner.userId, enforced.id);
          expect(yield* visible(member)).toEqual([context.id]);

          // deleting the resource deletes the rules naming it
          yield* TestServer.removeResource(owner.membership.id, rid("github"));
          expect(yield* visible(member)).toEqual([]);
        }),
      );
    });

    describe("rules for other members", () => {
      const user = scope.user;

      it.effect("lets managers make user rules for members, and list everyone's", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("ppl-owner");
          const admin = yield* seedColleague("ppl-admin", owner.membership, "admin");
          const member = yield* seedColleague("ppl-member", owner.membership, "member");
          const stranger = yield* seedMember("ppl-stranger");
          yield* TestServer.createResource(owner.membership.id, server("github"), null);
          const memberLaptop = yield* clients.create(member.userId, { name: "laptop" }, member.membership.id);
          const create = (who: typeof owner, request: Rule.CreateRule) =>
            configuration.createRule(who.membership, who.userId, request);

          const forMember = yield* create(admin, { ...ruleOf(user, "add", R("github")), userId: member.userId });
          expect(forMember).toMatchObject({ ...user, userId: member.userId });
          const ownersOwn = yield* create(owner, ruleOf(user, "remove", R("github")));
          expect(ownersOwn.userId).toBe(owner.userId);
          const org = yield* create(owner, ruleOf(scope.org, "add", R("github")));
          expect(org.userId).toBeNull();
          // the member sees the rule made for them as theirs
          expect((yield* configuration.listRules(member.membership.id, member.userId)).map((rule) => rule.id)).toEqual([
            forMember.id,
            org.id,
          ]);

          expect(yield* tagOf(create(member, { ...ruleOf(user, "add", R("github")), userId: owner.userId }))).toBe(
            "Forbidden",
          );
          const notMember = yield* create(owner, { ...ruleOf(user, "add", R("github")), userId: stranger.userId }).pipe(
            Effect.flip,
          );
          expect(notMember).toEqual(new Organization.MemberNotFound({ memberId: stranger.userId }));
          // a rule made for a member may name a client of theirs
          const onMembersLaptop = yield* create(owner, {
            ...ruleOf(scope.client(memberLaptop.slug), "add", R("github")),
            userId: member.userId,
          });
          expect(onMembersLaptop).toMatchObject({ userId: member.userId, when: { signals: ["client:laptop"] } });
          // naming oneself is the same as naming no one
          const ownClientRule = yield* create(member, {
            ...ruleOf(scope.when({ signals: ["client:laptop", "work"] }), "remove", R("github")),
            userId: member.userId,
          });
          expect(ownClientRule.userId).toBe(member.userId);

          // everyone's own rules, in creation order, whatever their conditions; not org rules
          const people = yield* configuration.listPeopleRules(owner.membership);
          expect(people.map((rule) => [rule.id, rule.userId])).toEqual([
            [forMember.id, member.userId],
            [ownersOwn.id, owner.userId],
            [onMembersLaptop.id, member.userId],
            [ownClientRule.id, member.userId],
          ]);
          expect(yield* tagOf(configuration.listPeopleRules(member.membership))).toBe("Forbidden");
          expect(yield* configuration.listPeopleRules(stranger.membership)).toEqual([]);
        }),
      );

      it.effect("updates rules in place, checking both the old rule and the new one", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("upd-owner");
          const member = yield* seedColleague("upd-member", owner.membership, "member");
          const other = yield* seedColleague("upd-other", owner.membership, "member");
          const stranger = yield* seedMember("upd-stranger");
          const orgId = owner.membership.id;
          yield* TestServer.createResource(orgId, server("github"), null);
          yield* TestServer.createResource(orgId, server("jira"), null);
          const team = yield* seedTeam("team-upd", orgId, "Platform", [member.userId]);
          const strangerTeam = yield* seedTeam("team-upd-x", stranger.membership.id, "Elsewhere", []);
          const memberLaptop = yield* clients.create(member.userId, { name: "laptop" }, member.membership.id);
          const org = scope.org;

          const first = yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(user, "add", R("github")),
          );
          const orgRule = yield* configuration.createRule(
            owner.membership,
            owner.userId,
            ruleOf(org, "add", R("jira")),
          );
          const clientRule = yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(scope.client(memberLaptop.slug), "remove", R("jira")),
          );
          const update = (who: typeof owner, ruleId: Rule.RuleId, request: Rule.UpdateRule) =>
            configuration.updateRule(who.membership, who.userId, ruleId, request);

          // a member edits their own rule: it keeps its ID and place
          // (other conditions than clientRule's: rules of an owner with the same conditions and mode are one)
          const edited = yield* update(member, first.id, ruleOf(scope.when({ path: ["/work/*"] }), "add", R("github")));
          expect(edited).toMatchObject({
            id: first.id,
            createdAt: first.createdAt,
            ...scope.when({ path: ["/work/*"] }),
            on: [R("github")],
            userId: member.userId,
          });
          expect((yield* configuration.listRules(orgId, member.userId)).map((rule) => rule.id)).toEqual([
            first.id,
            orgRule.id,
            clientRule.id,
          ]);

          // a member may not move their rule to the team or the organization, nor change an org rule
          expect(yield* tagOf(update(member, first.id, ruleOf(scope.team(team), "add", R("jira"))))).toBe("Forbidden");
          expect(yield* tagOf(update(member, first.id, ruleOf(org, "add", R("jira"))))).toBe("Forbidden");
          expect(yield* tagOf(update(member, orgRule.id, ruleOf(user, "add", R("jira"))))).toBe("Forbidden");
          // nor give it to someone else
          expect(
            yield* tagOf(update(member, first.id, { ...ruleOf(user, "add", R("jira")), userId: other.userId })),
          ).toBe("Forbidden");
          // others' rules are not found; the new rule is checked like a new one
          expect(yield* tagOf(update(other, first.id, ruleOf(user, "add", R("jira"))))).toBe("RuleNotFound");
          expect(yield* tagOf(update(other, clientRule.id, ruleOf(user, "add", R("jira"))))).toBe("RuleNotFound");
          expect(yield* tagOf(update(member, first.id, ruleOf(user, "add", R("nope"))))).toBe("ResourceNotFound");
          expect(yield* tagOf(update(member, first.id, ruleOf(user, "add", R("jira"), "enforce")))).toBe(
            "InvalidRequest",
          );
          expect(yield* tagOf(update(owner, orgRule.id, ruleOf(scope.team(strangerTeam), "add", R("jira"))))).toBe(
            "TeamNotFound",
          );
          // SAFETY: test fixture.
          expect(yield* tagOf(update(owner, "rul_missing" as Rule.RuleId, ruleOf(org, "add", R("jira"))))).toBe(
            "RuleNotFound",
          );

          // an owner moves an org rule to a team, and a member's user rule to another member
          const teamRule = yield* update(owner, orgRule.id, ruleOf(scope.team(team), "add", R("jira"), "enforce"));
          expect(teamRule).toMatchObject({ id: orgRule.id, mode: "enforce", userId: null });
          const othersRule = yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(user, "add", R("github")),
          );
          const kept = yield* update(owner, othersRule.id, ruleOf(user, "remove", R("github")));
          expect(kept.userId).toBe(member.userId);
          const moved = yield* update(owner, othersRule.id, {
            ...ruleOf(user, "add", R("github")),
            userId: other.userId,
          });
          expect(moved).toMatchObject({ id: othersRule.id, userId: other.userId });
          expect((yield* configuration.listRules(orgId, other.userId)).map((rule) => rule.id)).toEqual([
            orgRule.id,
            othersRule.id,
          ]);
          // a member's user rule made into an org rule by a manager belongs to no one
          const promoted = yield* update(owner, othersRule.id, ruleOf(org, "add", R("github")));
          expect(promoted.userId).toBeNull();
        }),
      );

      it.effect("lets managers delete a member's rules, and nobody else", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("del-owner");
          const member = yield* seedColleague("del-member", owner.membership, "member");
          const other = yield* seedColleague("del-other", owner.membership, "member");
          yield* TestServer.createResource(owner.membership.id, server("github"), null);
          const laptop = yield* clients.create(member.userId, { name: "laptop" }, member.membership.id);
          const userRule = yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(user, "add", R("github")),
          );
          const clientRule = yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(scope.client(laptop.slug), "add", R("github")),
          );

          expect(yield* tagOf(configuration.removeRule(other.membership, other.userId, userRule.id))).toBe(
            "RuleNotFound",
          );
          expect(yield* tagOf(configuration.removeRule(other.membership, other.userId, clientRule.id))).toBe(
            "RuleNotFound",
          );
          yield* configuration.removeRule(owner.membership, owner.userId, userRule.id);
          expect((yield* configuration.listRules(owner.membership.id, member.userId)).map((rule) => rule.id)).toEqual([
            clientRule.id,
          ]);

          // a member who leaves takes their rules along
          yield* configuration.forgetMember(owner.membership.id, member.userId);
          expect(yield* configuration.listRules(owner.membership.id, member.userId)).toEqual([]);
        }),
      );

      it.effect("explains another member's selection for managers, with that member's rules and client", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("exp-owner");
          const member = yield* seedColleague("exp-member", owner.membership, "member");
          const stranger = yield* seedMember("exp-stranger");
          const orgId = owner.membership.id;
          yield* TestServer.createResource(orgId, server("github"), null);
          yield* TestServer.createResource(orgId, server("jira"), null);
          const team = yield* seedTeam("team-exp", orgId, "Platform", [member.userId]);
          const laptop = yield* clients.create(member.userId, { name: "laptop" }, member.membership.id);
          const ownerLaptop = yield* clients.create(owner.userId, { name: "laptop" }, owner.membership.id);
          yield* configuration.createRule(owner.membership, owner.userId, ruleOf(scope.team(team), "add", R("jira")));
          yield* configuration.createRule(
            member.membership,
            member.userId,
            ruleOf(scope.client(laptop.slug), "add", R("github")),
          );
          const none = Selection.Context.cases.None.make({});
          const explain = (who: typeof owner, request: Selection.ExplainRequest) =>
            configuration.explain(who.membership, who.userId, request);

          const forMember = yield* explain(owner, { userId: member.userId, clientId: laptop.id, context: none });
          expect(forMember.teams).toEqual([{ id: team, name: "Platform" }]);
          expect(ids(forMember)).toEqual(["github", "jira"]);
          expect(ids(yield* explain(owner, { clientId: null, context: none }))).toEqual([]);
          expect(ids(yield* explain(member, { userId: member.userId, clientId: laptop.id, context: none }))).toEqual([
            "github",
            "jira",
          ]);

          // the client must be the member's, not the caller's
          expect(yield* tagOf(explain(owner, { userId: member.userId, clientId: ownerLaptop.id, context: none }))).toBe(
            "ClientNotFound",
          );
          expect(yield* tagOf(explain(member, { userId: owner.userId, clientId: null, context: none }))).toBe(
            "Forbidden",
          );
          expect(yield* tagOf(explain(owner, { userId: stranger.userId, clientId: null, context: none }))).toBe(
            "MemberNotFound",
          );
        }),
      );
    });

    describe("client conditions", () => {
      it.effect("match client signals, and lose a deleted client without widening a rule", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("mrm-owner");
          const orgId = owner.membership.id;
          yield* TestServer.createResource(orgId, server("github"), null);
          yield* TestServer.createResource(orgId, server("jira"), null);
          yield* TestServer.createResource(orgId, server("sentry"), null);
          const laptop = yield* clients.create(owner.userId, { name: "laptop" }, orgId);
          const desktop = yield* clients.create(owner.userId, { name: "desktop" }, orgId);
          const labeledClient = yield* clients.update(owner.userId, desktop.id, {
            signals: ["work", "server", "work"],
          });
          expect(labeledClient).toMatchObject({ name: "desktop", signals: ["server", "work"] });
          // renamed, the desktop keeps its slug, so rules naming it still match it
          const tower = yield* clients.update(owner.userId, desktop.id, { name: "tower" });
          expect(tower).toMatchObject({ slug: "desktop", signals: ["server", "work"] });

          const create = (when: Rule.Conditions, target: string) =>
            configuration.createRule(owner.membership, owner.userId, ruleOf(scope.when(when), "add", R(target)));
          const onlyLaptop = yield* create({ signals: ["client:laptop", "work"] }, "github");
          const laptopOrTower = yield* create({ signals: ["client:desktop", "client:laptop"] }, "jira");
          const onServers = yield* create({ signals: ["server"] }, "sentry");

          const none = Selection.Context.cases.None.make({});
          const onTower = yield* configuration.resolve(
            orgId,
            owner.userId,
            tower,
            none,
            SelectionEngine.contextSignals(tower, null),
          );
          expect(ids(onTower)).toEqual(["jira", "sentry"]);

          // the laptop's signal goes from the client group; a group of only it takes the rule along
          yield* clients.remove(owner.userId, laptop.id);
          const left = yield* configuration.listRules(orgId, owner.userId);
          expect(left.map((rule) => [rule.id, rule.when])).toEqual([
            [laptopOrTower.id, { signals: ["client:desktop"] }],
            [onServers.id, { signals: ["server"] }],
          ]);
          expect(left.map((rule) => rule.id)).not.toContain(onlyLaptop.id);
        }),
      );

      it.effect("drop a deleted client signal from each named rule without merging separate rules", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("mrt-owner");
          const orgId = owner.membership.id;
          yield* TestServer.createResource(orgId, server("github"), null);
          yield* TestServer.createResource(orgId, server("jira"), null);
          yield* TestServer.createResource(orgId, server("sentry"), null);
          const laptop = yield* clients.create(owner.userId, { name: "laptop" }, orgId);
          const desktop = yield* clients.create(owner.userId, { name: "desktop" }, orgId);

          const create = (name: string, when: Rule.Conditions, ...targets: ReadonlyArray<string>) =>
            configuration.createRule(owner.membership, owner.userId, {
              name,
              ...scope.when(when),
              on: targets.map(R),
              mode: "default",
            });
          const onLaptop = yield* create("Laptop", { signals: ["client:laptop"] }, "jira", "sentry");
          const onLaptopAtWork = yield* create("Laptop Work", { signals: ["client:laptop", "work"] }, "github");
          const onEitherAtWork = yield* create(
            "Work Machines",
            { signals: ["client:desktop", "client:laptop", "work"] },
            "sentry",
          );

          // the desktop goes, leaving both named rules intact with updated signals
          yield* clients.remove(owner.userId, desktop.id);
          const left = yield* configuration.listRules(orgId, owner.userId);
          expect(left.map((rule) => [rule.id, rule.when, resourceIds(rule.on)])).toEqual([
            [onLaptop.id, { signals: ["client:laptop"] }, ["jira", "sentry"]],
            [onLaptopAtWork.id, { signals: ["client:laptop", "work"] }, ["github"]],
            [onEitherAtWork.id, { signals: ["client:laptop", "work"] }, ["sentry"]],
          ]);
          expect(laptop.slug).toBe("laptop");
        }),
      );
    });

    describe("named contexts and personal bundles", () => {
      it.effect("creates, updates, enforces NamedContextInUse, and resolves rules bound to a Named Context", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const owner = yield* seedMember("ctx-owner");
          const member = yield* seedColleague("ctx-member", owner.membership, "member");
          const peer = yield* seedColleague("ctx-peer", owner.membership, "member");
          const orgId = owner.membership.id;
          yield* TestServer.createResource(orgId, server("jira"), null);

          const orgCtx = yield* configuration.createContext(owner.member, {
            id: NamedContext.ContextId.make("work-acme"),
            name: "Work · Acme",
            description: "Acme repositories",
            clauses: [{ path: ["/work/acme/**"] }, { gitRemote: ["github.com/acme/**"] }],
          });
          expect(orgCtx).toMatchObject({ name: "Work · Acme", ownerId: null });

          const personalCtx = yield* configuration.createContext(member.member, {
            id: NamedContext.ContextId.make("my-sandbox"),
            name: "My Sandbox",
            description: "",
            clauses: [{ path: ["/tmp/sandbox/**"] }],
            personal: true,
          });
          expect(personalCtx.ownerId).toBe(member.userId);
          expect((yield* configuration.visibleContexts(member.member)).map((c) => c.id)).toEqual([
            personalCtx.id,
            orgCtx.id,
          ]);
          expect((yield* configuration.visibleContexts(peer.member)).map((c) => c.id)).toEqual([orgCtx.id]);

          const rule = yield* configuration.createRule(member.membership, member.userId, {
            name: "Work Jira",
            description: "Enable Jira in Acme repos",
            owner: Rule.Owner.cases.User.make({}),
            contextId: orgCtx.id,
            on: [R("jira")],
            mode: "default",
          });
          expect(rule.contextId).toBe(orgCtx.id);

          // Deleting a context referenced by a rule fails with NamedContextInUse.
          expect(yield* tagOf(configuration.removeContext(owner.member, orgCtx.id))).toBe("NamedContextInUse");

          const inWork = yield* configuration.resolve(
            orgId,
            member.userId,
            null,
            Selection.Context.cases.Path.make({ path: "/work/acme/api" }),
            [],
          );
          expect(ids(inWork)).toEqual(["jira"]);
          expect(inWork.selected[0]?.steps[0]).toMatchObject({
            ruleName: "Work Jira",
            contextId: orgCtx.id,
            contextName: "Work · Acme",
          });

          // Removing the rule lets the context be removed cleanly.
          yield* configuration.removeRule(member.membership, member.userId, rule.id);
          yield* configuration.removeContext(owner.member, orgCtx.id);
          expect((yield* configuration.visibleContexts(peer.member)).map((c) => c.id)).toEqual([]);
        }),
      );

      it.effect("supports personal bundles with personal + org resources visible only to their owner", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const owner = yield* seedMember("pb-owner");
          const mia = yield* seedColleague("pb-mia", owner.membership, "member");
          const noah = yield* seedColleague("pb-noah", owner.membership, "member");
          const orgId = owner.membership.id;
          yield* TestServer.createResource(orgId, server("shared"), null);
          yield* TestServer.createResource(orgId, server("personal-srv", { personal: true }), mia.userId);

          const myBundle = yield* configuration.createBundle(mia.member, {
            id: bid("mia-stack"),
            name: "Mia Stack",
            description: "",
            personal: true,
            items: [R("shared"), R("personal-srv")],
          });
          expect(myBundle.ownerId).toBe(mia.userId);
          expect((yield* configuration.visibleBundles(mia.member)).map((b) => b.id)).toEqual(["mia-stack"]);
          expect((yield* configuration.visibleBundles(noah.member)).map((b) => b.id)).toEqual([]);

          yield* configuration.createRule(mia.membership, mia.userId, {
            name: "Use Mia Stack",
            owner: Rule.Owner.cases.User.make({}),
            on: [B("mia-stack")],
            mode: "default",
          });
          const resolved = yield* configuration.resolve(
            orgId,
            mia.userId,
            null,
            Selection.Context.cases.None.make({}),
            [],
          );
          expect(ids(resolved)).toEqual(["personal-srv", "shared"]);
        }),
      );
    });

    describe("resolve", () => {
      it.effect("resolves the selection from the stored configuration, teams and client", () =>
        Effect.gen(function* () {
          const configuration = yield* Configuration.Configuration;
          const clients = yield* Clients.Clients;
          const owner = yield* seedMember("sel-owner");
          const dev = yield* seedColleague("sel-dev", owner.membership, "member");
          const orgId = owner.membership.id;
          for (const request of [
            server("github"),
            server("jira"),
            server("sentry"),
            instructions("style", "Use tabs."),
          ]) {
            yield* TestServer.createResource(orgId, request, null);
          }
          yield* configuration.createBundle(owner.member, {
            id: bid("base"),
            name: "Base",
            description: "",
            items: [R("github"), R("style")],
          });
          const platform = yield* seedTeam("team-sel", orgId, "Platform", [dev.userId]);
          const laptop = yield* clients.create(dev.userId, { name: "laptop" }, orgId);
          const asOwner = (request: Rule.CreateRule) =>
            configuration.createRule(owner.membership, owner.userId, request);
          const asDev = (request: Rule.CreateRule) => configuration.createRule(dev.membership, dev.userId, request);

          yield* asOwner(ruleOf(scope.org, "add", B("base")));
          yield* asOwner(ruleOf(scope.team(platform), "add", R("sentry"), "enforce"));
          yield* asOwner(ruleOf(scope.team(platform), "add", R("jira"), "optional"));
          yield* asDev(ruleOf(scope.client(laptop.slug), "remove", R("sentry")));
          yield* asDev(ruleOf(scope.when({ path: ["/work/acme"] }), "add", R("jira")));

          const resolveFor = (context: Selection.Context) =>
            configuration.resolve(orgId, dev.userId, laptop, context, SelectionEngine.contextSignals(laptop, null));

          const plain = yield* resolveFor(Selection.Context.cases.None.make({}));
          expect(plain.teams).toEqual([{ id: platform, name: "Platform" }]);
          expect(ids(plain)).toEqual(["github", "sentry", "style"]);
          expect(
            plain.selected.find((entry) => entry.resource.id === "sentry")?.steps.map((step) => step.outcome),
          ).toEqual(["enforced", "blocked"]);

          const inProject = yield* resolveFor(Selection.Context.cases.Path.make({ path: "/work/acme/api" }));
          expect(ids(inProject)).toEqual(["github", "jira", "sentry", "style"]);

          // the owner is in no team: only the org rule applies
          const ownerSelection = yield* configuration.resolve(
            orgId,
            owner.userId,
            null,
            Selection.Context.cases.None.make({}),
            [],
          );
          expect(ids(ownerSelection)).toEqual(["github", "style"]);
          expect(Schema.is(Selection.Selection)(ownerSelection)).toBe(true);
        }),
      );
    });
  });
});
