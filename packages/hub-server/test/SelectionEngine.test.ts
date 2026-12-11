import type * as Client from "@agx-hub/domain/Client";
import type * as Team from "@agx-hub/domain/Team";
import * as Bundle from "@agx-hub/domain/Bundle";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as AccessGrants from "../src/AccessGrants.ts";
import * as SelectionEngine from "../src/SelectionEngine.ts";

const epoch = DateTime.makeUnsafe(0);

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;
// SAFETY: test fixtures; the IDs are valid slugs.
const bid = (id: string) => id as Bundle.BundleId;
// SAFETY: test fixtures.
const cid = (id: string) => id as NamedContext.ContextId;

const resource = (
  id: string,
  spec: Resource.ResourceSpec,
  labels: ReadonlyArray<string> = [],
  autoLabels: ReadonlyArray<string> = [],
): Resource.Resource => ({
  id: rid(id),
  name: id.toUpperCase(),
  description: "",
  spec,
  ownerId: null,
  draft: false,
  labels,
  autoLabels,
  createdAt: epoch,
  updatedAt: epoch,
});

const server = (id: string) =>
  resource(
    id,
    Resource.ResourceSpec.cases.McpServer.make({
      url: `https://${id}.example`,
      auth: [Resource.McpAuthMethod.cases.None.make({})],
      policy: Resource.defaultPolicy,
    }),
  );
const instructions = (id: string, content = `# ${id}`) =>
  resource(id, Resource.ResourceSpec.cases.Instructions.make({ content, order: 500 }));
const skill = (id: string) =>
  resource(id, Resource.ResourceSpec.cases.Skill.make({ sourceId: null, skillName: null, servedName: null }));
const prompt = (id: string) => resource(id, Resource.ResourceSpec.cases.Prompt.make({ arguments: [], template: "hi" }));

const R = (id: string) => Bundle.Item.cases.Resource.make({ resourceId: rid(id) });
const B = (id: string) => Bundle.Item.cases.Bundle.make({ bundleId: bid(id) });

// SAFETY: test fixtures.
const clientId = (id: string) => id as Client.ClientId;
// SAFETY: test fixtures.
const teamId = (id: string) => id as Team.TeamId;

// SAFETY: test fixtures.
const slug = (value: string) => value as Client.ClientSlug;

const laptop = { id: clientId("cli_laptop"), slug: slug("laptop"), name: "laptop", signals: ["work"] };
const desktop = { id: clientId("cli_desktop"), slug: slug("desktop"), name: "desktop", signals: [] };

/** Whose a rule is and when it applies. */
interface Scope {
  readonly owner: Rule.Owner;
  readonly when: Rule.Conditions;
}
const { Owner } = Rule;
const me = Owner.cases.User.make({});
const orgScope: Scope = { owner: Owner.cases.Org.make({}), when: {} };
const userScope: Scope = { owner: me, when: {} };
const scopes = {
  org: orgScope,
  team: (id: string): Scope => ({ owner: Owner.cases.Team.make({ teamId: teamId(id) }), when: {} }),
  user: userScope,
  /** On the client of this name: its `client:<name>` signal. */
  client: (name: string): Scope => ({ owner: me, when: { signals: [`client:${name}`] } }),
  path: (pathGlob: string, client: string | null = null): Scope => ({
    owner: me,
    when: client === null ? { path: [pathGlob] } : { path: [pathGlob], signals: [`client:${client}`] },
  }),
  remote: (pattern: string): Scope => ({ owner: me, when: { gitRemote: [pattern] } }),
  when: (when: Rule.Conditions, owner: Rule.Owner = me): Scope => ({ owner, when }),
};
/** A step's owner and matched conditions, when every value of the rule matched. */
const where = (scope: Scope) => ({ owner: scope.owner, matched: scope.when });

let seq = 0;
const rule = (
  scope: Scope,
  action: Rule.Action,
  target: Bundle.Item,
  mode: Rule.CascadeMode = "default",
  id?: string,
): SelectionEngine.StoredRule => {
  seq += 1;
  // SAFETY: test fixtures.
  const ruleId = (id ?? `rul_${seq}`) as Rule.RuleId;
  return {
    id: ruleId,
    seq,
    name: ruleId,
    description: "",
    enabled: true,
    priority: 0,
    kind: "manual",
    contextId: null,
    ...scope,
    ...Rule.listsOf({ [Rule.listOf[action]]: [target] }),
    mode,
    tighten: {},
    expiresAt: null,
    userId: null,
    createdAt: epoch,
  };
};
const add = (scope: Scope, target: Bundle.Item, mode: Rule.CascadeMode = "default", id?: string) =>
  rule(scope, "add", target, mode, id);
const remove = (scope: Scope, target: Bundle.Item, id?: string) => rule(scope, "remove", target, "default", id);

const none = Selection.Context.cases.None.make({});
const atPath = (path: string) => Selection.Context.cases.Path.make({ path });
const atRemote = (gitRemote: string) => Selection.Context.cases.GitRemote.make({ gitRemote });

/** Resolves on `laptop` by default; the context's signals are the client's, the harness's and `signals`. */
const resolve = ({
  harness = null,
  signals = [],
  ...input
}: Partial<Omit<SelectionEngine.Input, "signals" | "client">> & {
  readonly client?: (Client.ClientRef & { readonly signals: ReadonlyArray<string> }) | null;
  readonly rules: SelectionEngine.Input["rules"];
  readonly harness?: string | null;
  readonly signals?: ReadonlyArray<string>;
}) => {
  const client = input.client === undefined ? laptop : input.client;
  return SelectionEngine.resolve({
    resources: [server("github"), server("jira"), instructions("style"), skill("review"), prompt("standup")],
    bundles: [],
    teams: [],
    context: none,
    ...input,
    client,
    signals: SelectionEngine.contextSignals(client, harness, signals),
  });
};

/** Turns jira on at the current place of `context`, where a grant would. */
const atPlaceOf = (context: Selection.Context) => [
  add(scopes.when(AccessGrants.placeOf(context, laptop.slug)), R("jira")),
];

const selectedIds = (selection: Selection.Selection) => selection.selected.map((entry) => entry.resource.id);
const excludedIds = (selection: Selection.Selection) => selection.excluded.map((entry) => entry.resource.id);
const outcomes = (selection: Selection.Selection, id: string) =>
  [...selection.selected, ...selection.requestable, ...selection.excluded]
    .find((entry) => entry.resource.id === id)
    ?.steps.map((step) => step.outcome);

const L = (label: string) => Bundle.Item.cases.Label.make({ label });
/** A resource with people's labels and agx hub's. */
const labeled = (
  base: Resource.Resource,
  labels: ReadonlyArray<string>,
  autoLabels: ReadonlyArray<string> = [],
): Resource.Resource => resource(base.id, base.spec, labels, autoLabels);

describe("SelectionEngine.resolve", () => {
  describe("additions and removals", () => {
    it("selects nothing without rules", () => {
      const selection = resolve({ rules: [] });
      expect(selection.selected).toEqual([]);
      expect(selection.excluded).toEqual([]);
      expect(selection.issues).toEqual([]);
    });

    it("orders the selection by kind, then ID", () => {
      const selection = resolve({
        rules: [add(scopes.org, R("standup")), add(scopes.org, R("style")), add(scopes.org, R("review"))].concat([
          add(scopes.user, R("jira")),
          add(scopes.user, R("github")),
        ]),
      });
      expect(selectedIds(selection)).toEqual(["github", "jira", "review", "style", "standup"]);
    });

    it("lets a deeper scope remove what a shallower one added, and a still deeper one add it back", () => {
      const removed = resolve({ rules: [add(scopes.org, R("github")), remove(scopes.user, R("github"))] });
      expect(selectedIds(removed)).toEqual([]);
      expect(excludedIds(removed)).toEqual(["github"]);
      expect(outcomes(removed, "github")).toEqual(["included", "removed"]);

      const readded = resolve({
        context: atPath("/work/api"),
        rules: [
          add(scopes.org, R("github")),
          remove(scopes.client(laptop.name), R("github")),
          add(scopes.path("/work/*", laptop.name), R("github")),
        ],
      });
      expect(selectedIds(readded)).toEqual(["github"]);
      expect(outcomes(readded, "github")).toEqual(["included", "removed", "included"]);
    });

    it("applies rules shallow to deep whatever order they were created in", () => {
      // the user's removal was created first, the org's addition later: the user's still wins
      const selection = resolve({ rules: [remove(scopes.user, R("jira")), add(scopes.org, R("jira"))] });
      expect(selectedIds(selection)).toEqual([]);
      expect(outcomes(selection, "jira")).toEqual(["included", "removed"]);
    });

    it("lets off beat on within one scope regardless of creation order, unless priority overrides", () => {
      const removedLast = resolve({ rules: [add(scopes.user, R("jira")), remove(scopes.user, R("jira"))] });
      expect(selectedIds(removedLast)).toEqual([]);
      const addedLast = resolve({ rules: [remove(scopes.user, R("jira")), add(scopes.user, R("jira"))] });
      expect(selectedIds(addedLast)).toEqual([]);
      const prioritized = resolve({
        rules: [remove(scopes.user, R("jira")), { ...add(scopes.user, R("jira")), priority: 10 }],
      });
      expect(selectedIds(prioritized)).toEqual(["jira"]);
    });

    it("records a removal of something never added", () => {
      const selection = resolve({ rules: [remove(scopes.user, R("jira"))] });
      expect(excludedIds(selection)).toEqual(["jira"]);
      expect(outcomes(selection, "jira")).toEqual(["removed"]);
    });
  });

  describe("labels", () => {
    const resources = [
      labeled(server("github"), ["work"], ["host:github.example"]),
      labeled(server("jira"), [], ["host:jira.example"]),
      labeled(instructions("style"), ["work"]),
      skill("review"),
    ];

    it("reaches every resource with the label, its own or agx hub's, and records the label", () => {
      const selection = resolve({
        resources,
        rules: [add(scopes.user, L("work")), add(scopes.user, L("host:jira.example"))],
      });
      expect(selectedIds(selection)).toEqual(["github", "jira", "style"]);
      expect(selection.selected.map((entry) => entry.steps.map((step) => step.label))).toEqual([
        ["work"],
        ["host:jira.example"],
        ["work"],
      ]);
      expect(selection.issues).toEqual([]);
    });

    it("includes resources labeled later, and lets a deeper rule remove one of them", () => {
      const rules = [add(scopes.org, L("work")), remove(scopes.user, R("style"))];
      expect(selectedIds(resolve({ resources, rules }))).toEqual(["github"]);
      const later = [...resources, labeled(prompt("standup"), ["work"])];
      expect(selectedIds(resolve({ resources: later, rules }))).toEqual(["github", "standup"]);
    });

    it("reaches labeled resources through a bundle, and a label nobody has reaches nothing", () => {
      const selection = resolve({
        resources,
        bundles: [{ id: bid("everyday"), items: [L("work"), L("unused")] }],
        rules: [add(scopes.user, B("everyday"))],
      });
      expect(selectedIds(selection)).toEqual(["github", "style"]);
      expect(selection.selected[0]?.steps[0]).toMatchObject({ via: ["everyday"], label: "work" });
      expect(selection.issues).toEqual([]);
    });
  });

  describe("cascade modes", () => {
    const platform = { id: teamId("team_platform"), name: "Platform" };

    it("enforce: no deeper rule can remove it, and the attempts are recorded as blocked", () => {
      const selection = resolve({
        teams: [platform],
        context: atPath("/work/api"),
        rules: [
          add(scopes.team(platform.id), R("github"), "enforce"),
          remove(scopes.user, R("github")),
          remove(scopes.client(laptop.name), R("github")),
          remove(scopes.path("/work/**"), R("github")),
        ],
      });
      expect(selectedIds(selection)).toEqual(["github"]);
      expect(outcomes(selection, "github")).toEqual(["enforced", "blocked", "blocked", "blocked"]);
    });

    it("enforce at org level holds against team removals", () => {
      const selection = resolve({
        teams: [platform],
        rules: [add(scopes.org, R("style"), "enforce"), remove(scopes.team(platform.id), R("style"))],
      });
      expect(selectedIds(selection)).toEqual(["style"]);
      expect(outcomes(selection, "style")).toEqual(["enforced", "blocked"]);
    });

    it("enforce blocks the removal of a bundle that contains it, but not of the bundle's other resources", () => {
      const selection = resolve({
        bundles: [{ id: bid("base"), items: [R("github"), R("jira")] }],
        teams: [platform],
        rules: [
          add(scopes.team(platform.id), R("github"), "enforce"),
          add(scopes.org, B("base")),
          remove(scopes.user, B("base")),
        ],
      });
      expect(selectedIds(selection)).toEqual(["github"]);
      expect(excludedIds(selection)).toEqual(["jira"]);
      expect(outcomes(selection, "github")).toEqual(["included", "enforced", "blocked"]);
    });

    it("default: on, and a member may remove it", () => {
      const kept = resolve({ teams: [platform], rules: [add(scopes.team(platform.id), R("jira"))] });
      expect(selectedIds(kept)).toEqual(["jira"]);
      const removed = resolve({
        teams: [platform],
        rules: [add(scopes.team(platform.id), R("jira")), remove(scopes.user, R("jira"))],
      });
      expect(selectedIds(removed)).toEqual([]);
    });

    it("optional: off and offered until a member adds it", () => {
      const offered = resolve({ teams: [platform], rules: [add(scopes.team(platform.id), R("jira"), "optional")] });
      expect(selectedIds(offered)).toEqual([]);
      expect(excludedIds(offered)).toEqual(["jira"]);
      expect(outcomes(offered, "jira")).toEqual(["offered"]);

      const taken = resolve({
        teams: [platform],
        rules: [add(scopes.team(platform.id), R("jira"), "optional"), add(scopes.user, R("jira"))],
      });
      expect(selectedIds(taken)).toEqual(["jira"]);
      expect(outcomes(taken, "jira")).toEqual(["offered", "included"]);
    });

    it("optional does not turn off what a shallower rule turned on", () => {
      const selection = resolve({
        teams: [platform],
        rules: [add(scopes.org, R("jira")), add(scopes.team(platform.id), R("jira"), "optional")],
      });
      expect(selectedIds(selection)).toEqual(["jira"]);
      expect(outcomes(selection, "jira")).toEqual(["included", "offered"]);
    });

    it("treats a mode below team level as default", () => {
      const selection = resolve({
        rules: [add(scopes.user, R("jira"), "enforce"), remove(scopes.client(laptop.name), R("jira"))],
      });
      expect(selectedIds(selection)).toEqual([]);
      expect(selection.excluded[0]?.steps.map((step) => step.mode)).toEqual(["default", "default"]);
    });

    it("applies only the user's teams, in the order given", () => {
      const alpha = { id: teamId("team_a"), name: "Alpha" };
      const beta = { id: teamId("team_b"), name: "Beta" };
      const rules = [
        // created first, but Beta's rules apply after Alpha's
        remove(scopes.team(beta.id), R("jira")),
        add(scopes.team(alpha.id), R("jira")),
        add(scopes.team("team_other"), R("github")),
      ];
      const selection = resolve({ teams: SelectionEngine.orderTeams([beta, alpha]), rules });
      expect(selection.teams.map((team) => team.name)).toEqual(["Alpha", "Beta"]);
      expect(selectedIds(selection)).toEqual([]);
      expect(outcomes(selection, "jira")).toEqual(["included", "removed"]);
      expect(outcomes(selection, "github")).toBeUndefined();
    });
  });

  describe("bundles", () => {
    const bundles = [
      { id: bid("base"), items: [R("github"), R("style")] },
      { id: bid("web"), items: [B("base"), R("jira")] },
      { id: bid("all"), items: [B("web"), R("review")] },
    ];

    it("expands nested bundles and records the path of each resource", () => {
      const selection = resolve({ bundles, rules: [add(scopes.org, B("all"))] });
      expect(selectedIds(selection)).toEqual(["github", "jira", "review", "style"]);
      const via = (id: string) => selection.selected.find((entry) => entry.resource.id === id)?.steps[0]?.via;
      expect(via("github")).toEqual(["all", "web", "base"]);
      expect(via("jira")).toEqual(["all", "web"]);
      expect(via("review")).toEqual(["all"]);
    });

    it("expands bundles before removals: a deeper scope drops one resource of an inherited bundle", () => {
      const selection = resolve({ bundles, rules: [add(scopes.org, B("web")), remove(scopes.user, R("style"))] });
      expect(selectedIds(selection)).toEqual(["github", "jira"]);
      expect(excludedIds(selection)).toEqual(["style"]);
    });

    it("removing a bundle removes each resource it reaches, even ones another rule added", () => {
      const selection = resolve({
        bundles,
        rules: [add(scopes.org, R("github")), add(scopes.org, R("review")), remove(scopes.user, B("base"))],
      });
      expect(selectedIds(selection)).toEqual(["review"]);
      expect(excludedIds(selection)).toEqual(["github", "style"]);
    });

    it("counts a resource a bundle reaches twice once, through the first path", () => {
      const selection = resolve({
        bundles: [
          { id: bid("twice"), items: [R("github"), B("inner")] },
          { id: bid("inner"), items: [R("github")] },
        ],
        rules: [add(scopes.org, B("twice"))],
      });
      expect(selection.selected[0]?.steps).toHaveLength(1);
      expect(selection.selected[0]?.steps[0]?.via).toEqual(["twice"]);
    });

    it("reports a cycle and still applies the rest of the bundle", () => {
      const selection = resolve({
        bundles: [
          { id: bid("a"), items: [R("github"), B("b")] },
          { id: bid("b"), items: [R("jira"), B("a")] },
        ],
        rules: [add(scopes.org, B("a"), "default", "rul_cycle")],
      });
      expect(selectedIds(selection)).toEqual(["github", "jira"]);
      expect(selection.issues).toHaveLength(1);
      expect(Selection.Issue.guards.BundleCycle(selection.issues[0])).toBe(true);
      expect(selection.issues[0]).toMatchObject({ ruleId: "rul_cycle", path: ["a", "b", "a"] });
    });

    it("reports missing resources and bundles", () => {
      const selection = resolve({
        bundles: [{ id: bid("broken"), items: [R("gone"), B("vanished"), R("jira")] }],
        rules: [add(scopes.org, B("broken"), "default", "rul_b"), add(scopes.org, R("nope"), "default", "rul_n")],
      });
      expect(selectedIds(selection)).toEqual(["jira"]);
      expect(selection.issues.map((issue) => issue._tag)).toEqual([
        "MissingResource",
        "MissingBundle",
        "MissingResource",
      ]);
      expect(selection.issues[0]).toMatchObject({ ruleId: "rul_b", resourceId: "gone", via: ["broken"] });
      expect(selection.issues[2]).toMatchObject({ ruleId: "rul_n", resourceId: "nope", via: [] });
    });
  });

  describe("client and context rules", () => {
    it("applies client rules only on that client", () => {
      const rules = [add(scopes.client(laptop.name), R("jira"))];
      expect(selectedIds(resolve({ rules }))).toEqual(["jira"]);
      expect(selectedIds(resolve({ rules, client: desktop }))).toEqual([]);
      expect(selectedIds(resolve({ rules, client: null }))).toEqual([]);
    });

    it("matches a path rule against the path and every directory above it", () => {
      const rules = [add(scopes.path("/work/acme"), R("jira"))];
      expect(selectedIds(resolve({ rules, context: atPath("/work/acme") }))).toEqual(["jira"]);
      expect(selectedIds(resolve({ rules, context: atPath("/work/acme/api/src") }))).toEqual(["jira"]);
      expect(selectedIds(resolve({ rules, context: atPath("/work/acme-old") }))).toEqual([]);
      expect(selectedIds(resolve({ rules, context: atPath("/work") }))).toEqual([]);
      expect(selectedIds(resolve({ rules, context: none }))).toEqual([]);
    });

    it("keeps a grant's place to its own path or remote, whatever wildcards they hold", () => {
      const odd = atPlaceOf(atPath("/work/[draft]"));
      expect(selectedIds(resolve({ rules: odd, context: atPath("/work/[draft]") }))).toEqual(["jira"]);
      expect(selectedIds(resolve({ rules: odd, context: atPath("/work/d") }))).toEqual([]);
      const starred = atPlaceOf(atPath("/work/*"));
      expect(selectedIds(resolve({ rules: starred, context: atPath("/work/other") }))).toEqual([]);
      const remote = atPlaceOf(atRemote("https://github.com/acme/[x].git"));
      expect(selectedIds(resolve({ rules: remote, context: atRemote("git@github.com:acme/[x].git") }))).toEqual([
        "jira",
      ]);
      expect(selectedIds(resolve({ rules: remote, context: atRemote("git@github.com:acme/x.git") }))).toEqual([]);
    });

    it("matches path wildcards", () => {
      const star = [add(scopes.path("/work/*/api"), R("jira"))];
      expect(selectedIds(resolve({ rules: star, context: atPath("/work/acme/api") }))).toEqual(["jira"]);
      expect(selectedIds(resolve({ rules: star, context: atPath("/work/acme/web") }))).toEqual([]);
      const globstar = [add(scopes.path("/home/*/src/**/*.d"), R("jira"))];
      expect(selectedIds(resolve({ rules: globstar, context: atPath("/home/u/src/a/b/x.d/deeper") }))).toEqual([
        "jira",
      ]);
      const dotted = [add(scopes.path("/home/u/*"), R("jira"))];
      expect(selectedIds(resolve({ rules: dotted, context: atPath("/home/u/.config/app") }))).toEqual(["jira"]);
    });

    it("limits a path rule to its client", () => {
      const rules = [add(scopes.path("/work/**", desktop.name), R("jira"))];
      expect(selectedIds(resolve({ rules, context: atPath("/work/x"), client: desktop }))).toEqual(["jira"]);
      expect(selectedIds(resolve({ rules, context: atPath("/work/x"), client: laptop }))).toEqual([]);
    });

    it("applies a path rule without a client on every client", () => {
      const rules = [add(scopes.path("/home/u/work/acme"), R("jira"))];
      for (const client of [laptop, desktop, null]) {
        expect(selectedIds(resolve({ rules, context: atPath("/home/u/work/acme/api"), client }))).toEqual(["jira"]);
      }
      expect(selectedIds(resolve({ rules, context: none }))).toEqual([]);
    });

    it("matches Git remote patterns against the normalized remote", () => {
      const rules = [add(scopes.remote("github.com/acme/*"), R("github"))];
      for (const remote of [
        "git@github.com:acme/api.git",
        "https://github.com/acme/api",
        "https://user@GitHub.com/acme/api.git/",
        "ssh://git@github.com:22/acme/api.git",
      ]) {
        expect(selectedIds(resolve({ rules, context: atRemote(remote) })), remote).toEqual(["github"]);
      }
      expect(selectedIds(resolve({ rules, context: atRemote("git@github.com:other/api.git") }))).toEqual([]);
      expect(selectedIds(resolve({ rules, context: atRemote("git@gitlab.com:acme/api.git") }))).toEqual([]);
      expect(selectedIds(resolve({ rules, context: atPath("/work/acme/api") }))).toEqual([]);
    });

    it("does not match a path rule against a Git remote context", () => {
      const rules = [add(scopes.path("/**"), R("jira"))];
      expect(selectedIds(resolve({ rules, context: atRemote("github.com/acme/api") }))).toEqual([]);
    });

    it("applies less specific context rules first", () => {
      const rules = [
        // created first, but deeper: applies last
        remove(scopes.path("/work/acme/api"), R("jira")),
        add(scopes.path("/work/**"), R("jira")),
      ];
      const selection = resolve({ rules, context: atPath("/work/acme/api") });
      expect(selectedIds(selection)).toEqual([]);
      expect(outcomes(selection, "jira")).toEqual(["included", "removed"]);
    });
  });

  describe("provenance", () => {
    it("records every step with its rule, scope, mode and bundle path, in application order", () => {
      const platform = { id: teamId("team_p"), name: "Platform" };
      const selection = resolve({
        teams: [platform],
        bundles: [{ id: bid("base"), items: [R("github")] }],
        context: atRemote("git@github.com:acme/api.git"),
        rules: [
          remove(scopes.remote("github.com/acme/*"), R("github"), "r5"),
          add(scopes.user, R("github"), "default", "r3"),
          add(scopes.team(platform.id), B("base"), "default", "r2"),
          remove(scopes.client(laptop.name), B("base"), "r4"),
          add(scopes.org, R("github"), "optional", "r1"),
        ],
      });
      expect(selection.excluded).toHaveLength(1);
      expect(selection.excluded[0]?.steps).toEqual([
        {
          ruleId: "r1",
          ruleName: "r1",
          ruleDescription: "",
          contextId: null,
          contextName: null,
          ...where(scopes.org),
          action: "add",
          mode: "optional",
          via: [],
          label: null,
          connection: "default",
          outcome: "offered",
        },
        {
          ruleId: "r2",
          ruleName: "r2",
          ruleDescription: "",
          contextId: null,
          contextName: null,
          ...where(scopes.team(platform.id)),
          action: "add",
          mode: "default",
          via: ["base"],
          label: null,
          connection: "default",
          outcome: "included",
        },
        {
          ruleId: "r3",
          ruleName: "r3",
          ruleDescription: "",
          contextId: null,
          contextName: null,
          ...where(scopes.user),
          action: "add",
          mode: "default",
          via: [],
          label: null,
          connection: "default",
          outcome: "included",
        },
        {
          ruleId: "r4",
          ruleName: "r4",
          ruleDescription: "",
          contextId: null,
          contextName: null,
          ...where(scopes.client(laptop.name)),
          action: "remove",
          mode: "default",
          via: ["base"],
          label: null,
          connection: "default",
          outcome: "removed",
        },
        {
          ruleId: "r5",
          ruleName: "r5",
          ruleDescription: "",
          contextId: null,
          contextName: null,
          ...where(scopes.remote("github.com/acme/*")),
          action: "remove",
          mode: "default",
          via: [],
          label: null,
          connection: "default",
          outcome: "removed",
        },
      ]);
    });

    it("is deterministic", () => {
      const rules = [add(scopes.org, R("style")), add(scopes.org, R("github")), add(scopes.user, R("jira"))];
      expect(resolve({ rules })).toEqual(resolve({ rules: [...rules].reverse() }));
    });
  });
});

/** A skill resource for `sourceId`'s skill `teach`, created at `createdAt` milliseconds. */
const linked = (id: string, sourceId: string, servedName: string | null, createdAt: number): Resource.Resource => ({
  id: rid(id),
  name: id,
  description: "",
  spec: Resource.ResourceSpec.cases.Skill.make({ sourceId, skillName: "teach", servedName }),
  ownerId: null,
  draft: false,
  labels: [],
  autoLabels: [],
  createdAt: DateTime.makeUnsafe(createdAt),
  updatedAt: DateTime.makeUnsafe(createdAt),
});
const conflicts = (selection: Selection.Selection) => selection.issues.filter(Selection.Issue.guards.SkillNameConflict);
const served = (selection: Selection.Selection) =>
  SelectionEngine.servedSkillsOf(selection).map((ref) => [ref.resourceId, ref.servedName]);

describe("SelectionEngine served skill names", () => {
  const resources = [linked("mp-teach", "mattpocock", null, 2), linked("teach", "pstack", null, 1)];

  it("serves one skill per served name: the older resource's when rules are as specific", () => {
    const selection = resolve({ resources, rules: [add(scopes.org, R("mp-teach")), add(scopes.org, R("teach"))] });
    expect(selectedIds(selection)).toEqual(["mp-teach", "teach"]);
    expect(served(selection)).toEqual([["teach", "teach"]]);
    expect(conflicts(selection)).toEqual([
      Selection.Issue.cases.SkillNameConflict.make({
        servedName: "teach",
        resourceId: rid("mp-teach"),
        keptBy: rid("teach"),
      }),
    ]);
  });

  it("lets the more specific rule's skill have the name, whatever the rules' age", () => {
    const rules = [add(scopes.path("/w"), R("mp-teach")), add(scopes.team("t"), R("teach"))];
    const selection = resolve({
      resources,
      rules,
      teams: [{ id: teamId("t"), name: "T" }],
      context: atPath("/w/x"),
    });
    expect(served(selection)).toEqual([["mp-teach", "teach"]]);
    expect(conflicts(selection).map((issue) => issue.keptBy)).toEqual(["mp-teach"]);
  });

  it("serves both under different served names, without a conflict", () => {
    const renamed = [linked("mp-teach", "mattpocock", "teach-mp", 2), linked("teach", "pstack", null, 1)];
    const selection = resolve({
      resources: renamed,
      rules: [add(scopes.org, R("mp-teach")), add(scopes.org, R("teach"))],
    });
    expect(served(selection)).toEqual([
      ["mp-teach", "teach-mp"],
      ["teach", "teach"],
    ]);
    expect(conflicts(selection)).toEqual([]);
  });
});

describe("SelectionEngine.normalizeGitRemote", () => {
  it.each([
    ["git@github.com:org/repo.git", "github.com/org/repo"],
    ["https://github.com/org/repo", "github.com/org/repo"],
    ["https://github.com/org/repo.git/", "github.com/org/repo"],
    ["ssh://git@GitHub.com:2222/org/repo", "github.com/org/repo"],
    ["github.com/org/repo", "github.com/org/repo"],
    ["github.com/org/*", "github.com/org/*"],
    ["git@gitlab.example.com:group/sub/repo.git", "gitlab.example.com/group/sub/repo"],
  ])("%s is %s", (remote, normalized) => {
    expect(SelectionEngine.normalizeGitRemote(remote)).toBe(normalized);
  });
});

const RC = (id: string, connection: string) => Bundle.Item.cases.Resource.make({ resourceId: rid(id), connection });
const connectionsOf = (selection: Selection.Selection, id: string) =>
  selection.selected.find((entry) => entry.resource.id === id)?.connections;

describe("SelectionEngine connections", () => {
  it("uses the default connection unless a rule names one", () => {
    expect(connectionsOf(resolve({ rules: [add(scopes.user, R("jira"))] }), "jira")).toEqual(["default"]);
    expect(connectionsOf(resolve({ rules: [add(scopes.user, RC("jira", "client-x"))] }), "jira")).toEqual(["client-x"]);
  });

  it("serves one server with two connections, default first, each pair once", () => {
    const selection = resolve({
      rules: [
        add(scopes.path("/work/client"), RC("jira", "client-x")),
        add(scopes.org, R("jira")),
        add(scopes.user, RC("jira", "client-x")),
        add(scopes.user, RC("jira", "default")),
      ],
      context: atPath("/work/client/app"),
    });
    expect(selectedIds(selection)).toEqual(["jira"]);
    expect(connectionsOf(selection, "jira")).toEqual(["default", "client-x"]);
  });

  it("removes one named connection, or every one when a removal names none", () => {
    const both = [add(scopes.org, R("jira")), add(scopes.user, RC("jira", "client-x"))];
    const one = resolve({ rules: [...both, remove(scopes.client(laptop.name), RC("jira", "default"))] });
    expect(connectionsOf(one, "jira")).toEqual(["client-x"]);
    const none = resolve({ rules: [...both, remove(scopes.client(laptop.name), R("jira"))] });
    expect(excludedIds(none)).toEqual(["jira"]);
    expect(none.excluded[0]?.steps.map((step) => [step.connection, step.outcome])).toEqual([
      ["default", "included"],
      ["client-x", "included"],
      ["default", "removed"],
      ["client-x", "removed"],
    ]);
  });

  it("keeps an enforced connection on while another one goes", () => {
    const selection = resolve({
      rules: [
        add(scopes.org, R("jira"), "enforce"),
        add(scopes.user, RC("jira", "client-x")),
        remove(scopes.client(laptop.name), R("jira")),
      ],
    });
    expect(connectionsOf(selection, "jira")).toEqual(["default"]);
  });

  it("ignores connections for kinds other than MCP servers", () => {
    const selection = resolve({ rules: [add(scopes.user, RC("style", "work"))] });
    expect(connectionsOf(selection, "style")).toEqual([]);
    expect(selection.selected[0]?.steps[0]?.connection).toBeNull();
  });
});

describe("SelectionEngine conditions", () => {
  it("needs every condition (AND) and any value of one (OR)", () => {
    const rules = [
      add(scopes.when({ signals: ["client:desktop", "client:laptop"], path: ["/a/**", "/b/**"] }), R("jira")),
    ];
    // either client will do, and either path
    expect(selectedIds(resolve({ rules, context: atPath("/a/x") }))).toEqual(["jira"]);
    expect(selectedIds(resolve({ rules, context: atPath("/b/x") }))).toEqual(["jira"]);
    expect(selectedIds(resolve({ rules, context: atPath("/b/x"), client: desktop }))).toEqual(["jira"]);
    // a path that matches nothing, or no client, fails the whole rule
    expect(selectedIds(resolve({ rules, context: atPath("/c/x") }))).toEqual([]);
    expect(selectedIds(resolve({ rules, context: atPath("/a/x"), client: null }))).toEqual([]);
    expect(selectedIds(resolve({ rules, context: none }))).toEqual([]);
  });

  it("needs every signal group (AND) and any signal of one (OR)", () => {
    const rules = [add(scopes.when({ signals: ["harness:codex", "harness:cursor", "work"] }), R("jira"))];
    // laptop has signal work
    expect(selectedIds(resolve({ rules, harness: "codex" }))).toEqual(["jira"]);
    expect(selectedIds(resolve({ rules, harness: "cursor" }))).toEqual(["jira"]);
    expect(selectedIds(resolve({ rules, harness: "codex", client: desktop }))).toEqual([]);
    expect(selectedIds(resolve({ rules }))).toEqual([]);
  });

  it("matches a client by its name signal or by its own signals", () => {
    const bySignal = [add(scopes.when({ signals: ["work"] }), R("jira"))];
    expect(selectedIds(resolve({ rules: bySignal }))).toEqual(["jira"]);
    expect(selectedIds(resolve({ rules: bySignal, client: desktop }))).toEqual([]);
    const byName = [add(scopes.client(desktop.name), R("jira"))];
    expect(selectedIds(resolve({ rules: byName, client: desktop }))).toEqual(["jira"]);
    expect(selectedIds(resolve({ rules: byName }))).toEqual([]);
  });

  it("matches the harness", () => {
    const rules = [add(scopes.when({ signals: ["harness:codex", "harness:cursor"] }), R("style"))];
    expect(selectedIds(resolve({ rules, harness: "codex" }))).toEqual(["style"]);
    expect(selectedIds(resolve({ rules, harness: "claude-code" }))).toEqual([]);
    expect(selectedIds(resolve({ rules, harness: null }))).toEqual([]);
  });

  it("records which values of each condition matched", () => {
    const selection = resolve({
      harness: "codex",
      context: atRemote("git@github.com:acme/api.git"),
      rules: [
        add(
          scopes.when({
            signals: ["harness:codex", "server", "work"],
            gitRemote: ["github.com/acme/*", "gitlab.com/*"],
          }),
          R("jira"),
          "default",
          "rul_match",
        ),
      ],
    });
    expect(selection.signals).toEqual(["client:laptop", "harness:codex", "work"]);
    expect(selection.selected[0]?.steps[0]).toMatchObject({
      owner: me,
      matched: { signals: ["harness:codex", "work"], gitRemote: ["github.com/acme/*"] },
    });
    expect(SelectionEngine.describeStep(selection.selected[0]!.steps[0]!, selection)).toBe(
      '"rul_match" (me when harness:codex, work, remote github.com/acme/*): add -> included',
    );
  });

  it("labels a rule's signal groups, and a rule without conditions by its owner", () => {
    const selection = resolve({
      teams: [{ id: teamId("t"), name: "Backend" }],
      rules: [
        add(scopes.client(laptop.name), R("jira"), "default", "rul_laptop"),
        add(scopes.team("t"), R("github"), "enforce", "rul_team"),
      ],
    });
    const lines = selection.selected.map((entry) => SelectionEngine.describeStep(entry.steps[0]!, selection));
    expect(lines).toEqual([
      '"rul_team" (team Backend): add (enforce) -> enforced',
      '"rul_laptop" (me when client:laptop): add -> included',
    ]);
    expect(
      SelectionEngine.conditionsLabel({ signals: ["client:gone", "client:laptop", "work"], path: ["/a", "/b"] }),
    ).toBe("client:gone | client:laptop, work, path /a | /b");
  });
});

describe("SelectionEngine precedence", () => {
  const platform = { id: teamId("team_p"), name: "Platform" };

  it("applies org, then team, then the user's own rules, whatever their conditions", () => {
    const selection = resolve({
      teams: [platform],
      harness: "codex",
      rules: [
        remove(scopes.user, R("jira")),
        add(
          scopes.when({ signals: ["harness:codex", "work"] }, Owner.cases.Team.make({ teamId: platform.id })),
          R("jira"),
        ),
        remove(scopes.when({ signals: ["harness:codex"] }, Owner.cases.Org.make({})), R("jira")),
      ],
    });
    expect(selectedIds(selection)).toEqual([]);
    expect(excludedIds(selection)).toEqual(["jira"]);
    expect(outcomes(selection, "jira")).toEqual(["removed", "included", "removed"]);
  });

  it("lets more conditions win within a tier, whatever the rules' age", () => {
    const rules = [
      add(scopes.when({ signals: ["work"], path: ["/w/**"] }), R("jira")),
      remove(scopes.when({ path: ["/w/**"] }), R("jira")),
      add(scopes.user, R("jira")),
    ];
    const selection = resolve({ rules, context: atPath("/w/x") });
    expect(selectedIds(selection)).toEqual(["jira"]);
    expect(outcomes(selection, "jira")).toEqual(["included", "removed", "included"]);
  });

  it("then the deeper path pattern, and on equal scope off beats on unless priority overrides", () => {
    const deeper = resolve({
      context: atPath("/w/acme/api"),
      rules: [remove(scopes.path("/w/acme/**"), R("jira")), add(scopes.path("/w/**"), R("jira"))],
    });
    expect(selectedIds(deeper)).toEqual([]);
    const sameScope = resolve({
      context: atPath("/w/acme/api"),
      rules: [remove(scopes.path("/w/**"), R("jira")), add(scopes.path("/w/**"), R("jira"))],
    });
    expect(selectedIds(sameScope)).toEqual([]);
    const prioritized = resolve({
      context: atPath("/w/acme/api"),
      rules: [remove(scopes.path("/w/**"), R("jira")), { ...add(scopes.path("/w/**"), R("jira")), priority: 5 }],
    });
    expect(selectedIds(prioritized)).toEqual(["jira"]);
  });

  it("keeps an org enforce against the user's more specific removal", () => {
    const selection = resolve({
      context: atPath("/w/x"),
      harness: "codex",
      rules: [
        add(scopes.org, R("github"), "enforce"),
        remove(scopes.when({ signals: ["harness:codex", "work"], path: ["/w/**"] }), R("github")),
      ],
    });
    expect(selectedIds(selection)).toEqual(["github"]);
    expect(outcomes(selection, "github")).toEqual(["enforced", "blocked"]);
  });
});

const request = (scope: Scope, target: Bundle.Item, id?: string) => rule(scope, "request", target, "default", id);
const requestableIds = (selection: Selection.Selection) => selection.requestable.map((entry) => entry.resource.id);
const tightening = (base: SelectionEngine.StoredRule, tighten: Rule.Tightenings): SelectionEngine.StoredRule => ({
  ...base,
  tighten,
});

/** What one user rule tightening github with `tools` gives a call to `tool`. */
const policyFor = (tools: Record<string, Resource.ToolPolicy>, tool: string) => {
  const entry = resolve({
    rules: [tightening(add(scopes.user, R("github")), { [rid("github")]: { default: "allow", tools } })],
  }).selected[0];
  return entry === undefined ? undefined : Resource.toolPolicy(Selection.policiesOf(entry), tool);
};

describe("resources on request", () => {
  it("follows rule precedence among on, on request and off", () => {
    // the user's tier beats the org's, either way
    const offered = resolve({ rules: [add(scopes.org, R("github")), request(scopes.user, R("github"))] });
    expect(selectedIds(offered)).toEqual([]);
    expect(requestableIds(offered)).toEqual(["github"]);
    expect(outcomes(offered, "github")).toEqual(["included", "requestable"]);
    const opened = resolve({ rules: [request(scopes.org, R("github")), add(scopes.user, R("github"))] });
    expect(selectedIds(opened)).toEqual(["github"]);
    expect(requestableIds(opened)).toEqual([]);

    // more conditions win, then the deeper path, and on equal scope off beats offer unless priority overrides
    const here = resolve({
      context: atPath("/w/acme"),
      rules: [request(scopes.path("/w/acme"), R("jira")), remove(scopes.user, R("jira"))],
    });
    expect(requestableIds(here)).toEqual(["jira"]);
    const deeper = resolve({
      context: atPath("/w/acme/api"),
      rules: [add(scopes.path("/w/acme/**"), R("jira")), request(scopes.path("/w/**"), R("jira"))],
    });
    expect(selectedIds(deeper)).toEqual(["jira"]);
    const sameScope = resolve({
      rules: [remove(scopes.user, R("jira")), request(scopes.user, R("jira"))],
    });
    expect(excludedIds(sameScope)).toEqual(["jira"]);
    expect(requestableIds(sameScope)).toEqual([]);
    const prioritized = resolve({
      rules: [remove(scopes.user, R("jira")), { ...request(scopes.user, R("jira")), priority: 1 }],
    });
    expect(requestableIds(prioritized)).toEqual(["jira"]);
    expect(excludedIds(prioritized)).toEqual([]);
    const removedAfter = resolve({ rules: [request(scopes.user, R("jira")), remove(scopes.user, R("jira"))] });
    expect(excludedIds(removedAfter)).toEqual(["jira"]);
    expect(requestableIds(removedAfter)).toEqual([]);

    // an enforced resource stays on
    const enforced = resolve({ rules: [add(scopes.org, R("github"), "enforce"), request(scopes.user, R("github"))] });
    expect(selectedIds(enforced)).toEqual(["github"]);
    expect(outcomes(enforced, "github")).toEqual(["enforced", "blocked"]);
  });

  it("turns on what a session was granted from on request, and nothing else", () => {
    const rules = [request(scopes.org, R("github")), remove(scopes.org, R("jira")), add(scopes.org, R("style"))];
    const grants: ReadonlyArray<SelectionEngine.Grant> = [
      { resourceId: rid("github"), connection: Resource.defaultConnection, expiresAt: null },
      { resourceId: rid("jira"), connection: Resource.defaultConnection, expiresAt: null },
    ];
    const selection = resolve({ rules, grants });
    expect(selectedIds(selection)).toEqual(["github", "style"]);
    expect(selection.selected[0]).toMatchObject({ connections: ["default"], granted: ["default"] });
    expect(excludedIds(selection)).toEqual(["jira"]);

    // a grant runs out with its expiry
    const later = DateTime.makeUnsafe(10_000);
    const expired = resolve({ rules, grants: [{ ...grants[0]!, expiresAt: DateTime.makeUnsafe(5000) }], now: later });
    expect(requestableIds(expired)).toEqual(["github"]);
  });

  it("leaves out rules past their expiry", () => {
    const grant = { ...add(scopes.user, R("github")), expiresAt: DateTime.makeUnsafe(5000) };
    const rules = [request(scopes.org, R("github")), grant];
    expect(selectedIds(resolve({ rules, now: DateTime.makeUnsafe(4999) }))).toEqual(["github"]);
    expect(requestableIds(resolve({ rules, now: DateTime.makeUnsafe(5000) }))).toEqual(["github"]);
  });

  it("tightens tool policy to the strictest of the server's own and every applying rule's", () => {
    const strict = resource(
      "github",
      Resource.ResourceSpec.cases.McpServer.make({
        url: "https://github.example",
        auth: [Resource.McpAuthMethod.cases.None.make({})],
        policy: { default: "allow", tools: { delete_repo: "block", merge: "ask" } },
      }),
    );
    const selection = resolve({
      resources: [strict],
      harness: "codex",
      rules: [
        tightening(add(scopes.org, R("github")), { [rid("github")]: { default: "allow", tools: { push: "ask" } } }),
        // a rule cannot loosen: allow here is no tightening, and block on the server stays
        tightening(add(scopes.user, R("github")), {
          [rid("github")]: { default: "allow", tools: { delete_repo: "allow", merge: "allow" } },
        }),
        tightening(request(scopes.when({ signals: ["harness:codex"] }), R("github")), {
          [rid("github")]: { default: "ask", tools: { push: "block" } },
        }),
        // a rule that does not apply tightens nothing
        tightening(add(scopes.when({ signals: ["harness:opencode"] }), R("github")), {
          [rid("github")]: { default: "block", tools: {} },
        }),
      ],
    });
    const [entry] = selection.requestable;
    const policies = entry === undefined ? [] : Selection.policiesOf(entry);
    expect(
      Object.fromEntries(
        ["delete_repo", "push", "merge", "list"].map((tool) => [tool, Resource.toolPolicy(policies, tool)]),
      ),
    ).toEqual({ delete_repo: "block", push: "block", merge: "ask", list: "ask" });
    expect(entry?.tightenings.map((item) => item.owner._tag)).toEqual(["Org", "User", "User"]);
  });

  it("takes tool names and patterns with *, and refuses other wildcards", () => {
    expect(["delete_repo", "delete_*", "*_write", "*", "get_*_by_id"].every(Resource.isToolPattern)).toBe(true);
    expect(["", " ", "delete_?", "[ab]_tool", "{a,b}", "two words"].some(Resource.isToolPattern)).toBe(false);
  });

  it("resolves a tool by its own name over patterns, then the longest pattern, then the stricter", () => {
    // `*` matches any run of characters, also none
    expect(policyFor({ "delete_*": "block" }, "delete_repo")).toBe("block");
    expect(policyFor({ "delete_*": "block" }, "delete_")).toBe("block");
    expect(policyFor({ "*_write": "ask" }, "file_write")).toBe("ask");
    expect(policyFor({ "*_write": "ask" }, "file_read")).toBe("allow");
    expect(policyFor({ "*": "ask" }, "anything")).toBe("ask");
    expect(policyFor({ "get_*_by_id": "block" }, "get_issue_by_id")).toBe("block");
    expect(policyFor({ "get_*_by_id": "block" }, "get_issue")).toBe("allow");
    // a tool's own name beats every pattern, also a stricter one
    expect(policyFor({ "delete_*": "block", delete_draft: "ask" }, "delete_draft")).toBe("ask");
    // the pattern with the most literal characters wins, also when it is the looser one
    expect(policyFor({ "*": "block", "read_*": "ask" }, "read_file")).toBe("ask");
    expect(policyFor({ "*": "block", "read_*": "ask" }, "write_file")).toBe("block");
    // patterns as long: the stricter
    expect(policyFor({ "get_*": "ask", "*_raw": "block" }, "get_raw")).toBe("block");
    expect(policyFor({ "*_raw": "block", "get_*": "ask" }, "get_raw")).toBe("block");
  });

  it("takes the strictest of the server's own and each rule's pattern, each resolved on its own", () => {
    // one rule's longer pattern does not hide another rule's shorter one
    const selection = resolve({
      rules: [
        tightening(add(scopes.org, R("github")), { [rid("github")]: { default: "allow", tools: { "abc*": "ask" } } }),
        tightening(add(scopes.user, R("github")), { [rid("github")]: { default: "allow", tools: { "*d": "block" } } }),
      ],
    });
    const policies = Selection.policiesOf(selection.selected[0]!);
    expect(Resource.toolPolicy(policies, "abcd")).toBe("block");
    expect(Resource.toolPolicy(policies, "abce")).toBe("ask");
    expect(Resource.toolPolicy(policies, "xyz")).toBe("allow");
  });
});

/** A rule of `scope` with the lists `given`. */
const lists = (scope: Scope, given: Partial<Rule.TargetLists>, id?: string): SelectionEngine.StoredRule => ({
  ...add(scope, R("none"), "default", id),
  ...Rule.listsOf(given),
});

describe("several lists in one rule", () => {
  it("turns on, offers and turns off at once", () => {
    const selection = resolve({
      rules: [lists(scopes.user, { on: [R("github")], offer: [R("jira")], off: [R("style")] }, "rul_mix")],
    });
    expect(selectedIds(selection)).toEqual(["github"]);
    expect(requestableIds(selection)).toEqual(["jira"]);
    expect(excludedIds(selection)).toEqual(["style"]);
    const steps = [...selection.selected, ...selection.requestable, ...selection.excluded].map((entry) =>
      entry.steps.map((step) => SelectionEngine.describeStep(step, selection)),
    );
    expect(steps).toEqual([
      ['"rul_mix" (me): add -> included'],
      ['"rul_mix" (me): request -> requestable'],
      ['"rul_mix" (me): remove -> removed'],
    ]);
  });

  it("applies its lists in order, so what it turns off of a bundle it turns on stays off", () => {
    const selection = resolve({
      bundles: [{ id: bid("base"), items: [R("github"), R("jira")] }],
      rules: [lists(scopes.user, { off: [R("jira")], on: [B("base")] })],
    });
    expect(selectedIds(selection)).toEqual(["github"]);
    expect(outcomes(selection, "jira")).toEqual(["included", "removed"]);
  });

  it("gives its cascade mode only to what it turns on", () => {
    const selection = resolve({
      rules: [
        lists(scopes.org, { on: [R("github")], off: [R("jira")] }),
        add(scopes.user, R("jira")),
        remove(scopes.user, R("github")),
      ].map((rule, index) => (index === 0 ? { ...rule, mode: "enforce" as const } : rule)),
    });
    expect(selectedIds(selection)).toEqual(["github", "jira"]);
    expect(outcomes(selection, "github")).toEqual(["enforced", "blocked"]);
    expect(outcomes(selection, "jira")).toEqual(["removed", "included"]);
  });

  it("tightens the servers it offers, not only those it turns on", () => {
    const selection = resolve({
      rules: [
        tightening(lists(scopes.user, { offer: [R("github")] }), {
          [rid("github")]: { default: "allow", tools: { "push*": "block" } },
        }),
      ],
    });
    const [entry] = selection.requestable;
    expect(entry === undefined ? [] : entry.tightenings.map((item) => item.policy.tools)).toEqual([
      { "push*": "block" },
    ]);
  });
});

describe("SelectionEngine v2 (Variant A, Named Contexts, tightenings, annotations)", () => {
  const workContext: NamedContext.NamedContext = {
    id: cid("ctx_work"),
    name: "Work · Acme",
    description: "Acme repositories",
    ownerId: null,
    clauses: [{ path: ["/work/acme/**"] }, { gitRemote: ["gitlab.example.com/acme/**"] }],
    createdAt: epoch,
    updatedAt: epoch,
  };

  it("resolves orthogonal rules (path vs harness signal) with off > offer > on, unless priority overrides", () => {
    const onInPath = add(scopes.path("/work/acme/**"), R("jira"), "default", "rul_work");
    const offInCodex = remove(scopes.when({ signals: ["harness:codex"] }), R("jira"), "rul_codex");

    // Regardless of rule order, off beats on for orthogonal 1-condition rules.
    expect(
      selectedIds(resolve({ rules: [onInPath, offInCodex], context: atPath("/work/acme/api"), harness: "codex" })),
    ).toEqual([]);
    expect(
      selectedIds(resolve({ rules: [offInCodex, onInPath], context: atPath("/work/acme/api"), harness: "codex" })),
    ).toEqual([]);

    // Explicit priority lets the path rule win over the orthogonal removal.
    const prioritized = { ...onInPath, priority: 10 };
    expect(
      selectedIds(resolve({ rules: [offInCodex, prioritized], context: atPath("/work/acme/api"), harness: "codex" })),
    ).toEqual(["jira"]);
  });

  it("produces identical selection when a single on+off rule is split into two rules in either order", () => {
    const bundles = [{ id: bid("base"), items: [R("github"), R("jira")] }];
    const single = resolve({ bundles, rules: [lists(scopes.user, { on: [B("base")], off: [R("jira")] })] });
    const splitA = resolve({ bundles, rules: [add(scopes.user, B("base")), remove(scopes.user, R("jira"))] });
    const splitB = resolve({ bundles, rules: [remove(scopes.user, R("jira")), add(scopes.user, B("base"))] });
    expect(selectedIds(single)).toEqual(["github"]);
    expect(selectedIds(splitA)).toEqual(["github"]);
    expect(selectedIds(splitB)).toEqual(["github"]);
    expect(excludedIds(splitA)).toEqual(["jira"]);
    expect(excludedIds(splitB)).toEqual(["jira"]);
  });

  it("ignores disabled rules for both selection and tightening", () => {
    const disabledAdd = { ...add(scopes.user, R("github")), enabled: false };
    const disabledTighten = {
      ...tightening(lists(scopes.user, {}), { [rid("jira")]: { default: "block", tools: {} } }),
      enabled: false,
    };
    const selection = resolve({ rules: [disabledAdd, add(scopes.user, R("jira")), disabledTighten] });
    expect(selectedIds(selection)).toEqual(["jira"]);
    expect(selection.selected[0]?.tightenings).toEqual([]);
  });

  it("matches Named Contexts (OR of ANDs), supports inline refinement, and reports MissingContext", () => {
    const onWork: SelectionEngine.StoredRule = {
      ...add(scopes.user, R("jira"), "default", "rul_work"),
      name: "Work stack",
      description: "Enable Jira in Acme repos",
      contextId: workContext.id,
    };
    const offInCodexWork: SelectionEngine.StoredRule = {
      ...remove(scopes.when({ signals: ["harness:codex"] }), R("jira"), "rul_codex_work"),
      name: "No Jira in Codex",
      contextId: workContext.id,
    };

    // Matches either the path clause or the gitRemote clause.
    const byPath = resolve({ contexts: [workContext], rules: [onWork], context: atPath("/work/acme/web") });
    expect(selectedIds(byPath)).toEqual(["jira"]);
    expect(byPath.selected[0]?.steps[0]).toMatchObject({
      ruleName: "Work stack",
      ruleDescription: "Enable Jira in Acme repos",
      contextId: workContext.id,
      contextName: "Work · Acme",
    });
    expect(SelectionEngine.describeStep(byPath.selected[0]!.steps[0]!, byPath)).toBe(
      '"Work stack" [Work · Acme] (me when path /work/acme/**): add -> included — Enable Jira in Acme repos',
    );

    const byRemote = resolve({
      contexts: [workContext],
      rules: [onWork],
      context: atRemote("git@gitlab.example.com:acme/api.git"),
    });
    expect(selectedIds(byRemote)).toEqual(["jira"]);

    // Inline refinement adds a signal condition on top of the context, so it strictly dominates the unrefined rule.
    const refined = resolve({
      contexts: [workContext],
      rules: [offInCodexWork, onWork],
      context: atPath("/work/acme/web"),
      harness: "codex",
    });
    expect(selectedIds(refined)).toEqual([]);

    // Missing context produces a MissingContext issue and skips the rule.
    const missing = resolve({ contexts: [], rules: [onWork], context: atPath("/work/acme/web") });
    expect(selectedIds(missing)).toEqual([]);
    expect(missing.issues).toEqual([
      Selection.Issue.cases.MissingContext.make({ ruleId: onWork.id, contextId: workContext.id }),
    ]);
  });

  it("applies standalone policy tightenings by server ID, label:<label>, and wildcard *", () => {
    const resources = [labeled(server("github"), ["prod"]), labeled(server("jira"), ["internal"])];
    const standalone = (id: string, tighten: Rule.Tightenings): SelectionEngine.StoredRule => ({
      ...lists(scopes.user, {}, id),
      name: id,
      tighten,
    });
    const selection = resolve({
      resources,
      rules: [
        add(scopes.user, R("github")),
        add(scopes.user, R("jira")),
        standalone("rul_all", { "*": { default: "allow", tools: {}, annotations: { destructive: "ask" } } }),
        standalone("rul_prod", { "label:prod": { default: "allow", tools: { "delete_*": "block" } } }),
      ],
    });
    const gh = selection.selected.find((e) => e.resource.id === "github")!;
    const jr = selection.selected.find((e) => e.resource.id === "jira")!;
    expect(Resource.toolPolicy(Selection.policiesOf(gh), "delete_repo", { destructiveHint: true })).toBe("block");
    expect(Resource.toolPolicy(Selection.policiesOf(gh), "force_push", { destructiveHint: true })).toBe("ask");
    expect(Resource.toolPolicy(Selection.policiesOf(gh), "list_repos", { readOnlyHint: true })).toBe("allow");
    expect(Resource.toolPolicy(Selection.policiesOf(jr), "delete_issue", { destructiveHint: true })).toBe("ask");
    expect(Resource.toolPolicy(Selection.policiesOf(jr), "get_issue", { readOnlyHint: true })).toBe("allow");
  });

  it("resolves annotation-aware policies (exact > wildcard > annotation > default) and presets", () => {
    const safe = Resource.policyForPreset("safe");
    expect(Resource.detectPolicyPreset(safe)).toBe("safe");
    expect(Resource.policyOf(safe, "list_items", { readOnlyHint: true })).toBe("allow");
    expect(Resource.policyOf(safe, "create_item", { readOnlyHint: false })).toBe("ask");
    expect(Resource.policyOf(safe, "delete_item", { destructiveHint: true })).toBe("ask");
    // destructive wins over readOnly if both flags are set
    expect(Resource.policyOf(safe, "weird_tool", { readOnlyHint: true, destructiveHint: true })).toBe("ask");

    const readOnly = Resource.policyForPreset("read_only");
    expect(Resource.detectPolicyPreset(readOnly)).toBe("read_only");
    expect(Resource.policyOf(readOnly, "get_item", { readOnlyHint: true })).toBe("allow");
    expect(Resource.policyOf(readOnly, "update_item", { readOnlyHint: false })).toBe("block");
    expect(Resource.policyOf(readOnly, "unknown_tool", undefined)).toBe("block");

    // Exact tool name and wildcard patterns beat annotation policies inside one policy.
    const withOverrides: Resource.McpServerPolicy = {
      ...readOnly,
      tools: { "get_secret*": "block", create_draft: "allow" },
    };
    expect(Resource.detectPolicyPreset(withOverrides)).toBe("read_only");
    expect(Resource.detectPolicyPreset({ default: "block", tools: {} })).toBe("custom");
    expect(Resource.policyOf(withOverrides, "get_secret_key", { readOnlyHint: true })).toBe("block");
    expect(Resource.policyOf(withOverrides, "create_draft", { readOnlyHint: false })).toBe("allow");
    expect(Resource.policyOf(withOverrides, "get_public", { readOnlyHint: true })).toBe("allow");

    // Preserves annotation exceptions inside a tightening with a strict default (e.g. read-only tightening).
    const normalized = Rule.normalizeTightening(readOnly);
    expect(normalized).toEqual({ default: "block", tools: {}, annotations: { readOnly: "allow" } });
    expect(Resource.toolPolicy([Resource.defaultPolicy, normalized], "get_item", { readOnlyHint: true })).toBe("allow");
    expect(Resource.toolPolicy([Resource.defaultPolicy, normalized], "update_item", { readOnlyHint: false })).toBe(
      "block",
    );
  });
});
