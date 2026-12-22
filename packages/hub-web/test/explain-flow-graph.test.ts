import * as Bundle from "@agx-hub/domain/Bundle";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Match from "effect/Match";
import { buildExplainFlow, connectedSubgraph } from "../src/components/explain-flow-graph.ts";
import type { FlowNames } from "../src/components/explain-flow-graph.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

const bundleNames = new Map<string, string>([
  ["vcs", "VCS & Git"],
  ["t3code", "T3Code"],
  ["infra", "Infra & SSH"],
]);

const names: FlowNames = {
  bundleName: (id) => bundleNames.get(id) ?? id,
  contextName: (id) => (id === "work" ? "Work workspace" : id),
};

const makeResource = (
  id: string,
  name: string,
  kind: Resource.ResourceKind,
  opts: { readonly description?: string | undefined; readonly content?: string | undefined } = {},
): Resource.Resource => {
  const spec: Resource.ResourceSpec = Match.value(kind).pipe(
    Match.when("mcp_server", () =>
      Resource.ResourceSpec.cases.McpServer.make({
        url: Resource.HttpUrl.make(`https://mcp.example.com/${id}`),
        auth: [Resource.McpAuthMethod.cases.None.make({})],
        policy: Resource.defaultPolicy,
      }),
    ),
    Match.when("instructions", () =>
      Resource.ResourceSpec.cases.Instructions.make({
        content: opts.content ?? `# ${name}`,
        order: Resource.InstructionsOrder.make(100),
      }),
    ),
    Match.when("prompt", () =>
      Resource.ResourceSpec.cases.Prompt.make({ arguments: [], template: opts.content ?? name }),
    ),
    Match.when("system_prompt", () =>
      Resource.ResourceSpec.cases.SystemPrompt.make({
        target: "base",
        mode: "append",
        content: opts.content ?? name,
        patch: [],
        order: 500,
        onMiss: "warn",
      }),
    ),
    Match.when("skill", () =>
      Resource.ResourceSpec.cases.Skill.make({
        sourceId: null,
        skillName: null,
        servedName: null,
      }),
    ),
    Match.exhaustive,
  );
  return {
    id: Resource.ResourceId.make(id),
    name,
    description: opts.description ?? "",
    spec,
    ownerId: null,
    draft: false,
    labels: [],
    autoLabels: [],
    createdAt: now,
    updatedAt: now,
  };
};

const makeStep = (
  ruleId: string,
  ruleName: string,
  opts: {
    readonly bundleId?: string | undefined;
    readonly contextId?: string | undefined;
    readonly contextName?: string | undefined;
    readonly action?: Rule.Action | undefined;
    readonly outcome?: Selection.Outcome | undefined;
  } = {},
): Selection.Step => ({
  ruleId: Rule.RuleId.make(ruleId),
  ruleName,
  ruleDescription: "",
  contextId: opts.contextId === undefined ? null : NamedContext.ContextId.make(opts.contextId),
  contextName: opts.contextName ?? null,
  owner: Rule.Owner.cases.User.make({}),
  matched: {},
  action: opts.action ?? "add",
  mode: "default",
  via: opts.bundleId === undefined ? [] : [Bundle.BundleId.make(opts.bundleId)],
  label: null,
  connection: null,
  outcome: opts.outcome ?? "included",
});

const makeRule = (id: string, name: string, enabled = true): Rule.Rule => ({
  id: Rule.RuleId.make(id),
  name,
  description: "",
  enabled,
  priority: 0,
  kind: "manual",
  owner: Rule.Owner.cases.User.make({}),
  contextId: null,
  when: {},
  on: [],
  offer: [],
  off: [],
  mode: "default",
  tighten: {},
  expiresAt: null,
  userId: null,
  createdAt: now,
});

const makeEntry = (
  resource: Resource.Resource,
  steps: ReadonlyArray<Selection.Step>,
  opts: {
    readonly connections?: ReadonlyArray<string> | undefined;
    readonly tightenings?: ReadonlyArray<Selection.Tightening> | undefined;
  } = {},
): Selection.Entry => ({
  resource,
  connections: (opts.connections ?? []).map((c) => Resource.ConnectionName.make(c)),
  requestable: [],
  granted: [],
  steps: [...steps],
  tightenings: [...(opts.tightenings ?? [])],
});

const emptySelection = (parts: {
  readonly selected?: ReadonlyArray<Selection.Entry> | undefined;
  readonly requestable?: ReadonlyArray<Selection.Entry> | undefined;
  readonly excluded?: ReadonlyArray<Selection.Entry> | undefined;
}): Selection.Selection => ({
  client: null,
  context: Selection.Context.cases.None.make({}),
  signals: [],
  teams: [],
  selected: [...(parts.selected ?? [])],
  requestable: [...(parts.requestable ?? [])],
  excluded: [...(parts.excluded ?? [])],
  issues: [],
});

const makeBundle = (id: string, name: string, items: ReadonlyArray<Bundle.Item>): Bundle.Bundle => ({
  id: Bundle.BundleId.make(id),
  name,
  description: "",
  ownerId: null,
  items: [...items],
  createdAt: now,
  updatedAt: now,
});

const resourceItem = (id: string): Bundle.Item =>
  Bundle.Item.cases.Resource.make({ resourceId: Resource.ResourceId.make(id) });

describe("buildExplainFlow", () => {
  it("groups mixed-kind bundles by purpose, auto-expands small bundles, and keeps tightened resources visible", () => {
    const vcsStep = makeStep("r-global", "Global defaults", { bundleId: "vcs" });
    const infraStep = makeStep("r-global", "Global defaults", { bundleId: "infra" });
    const tightening: Selection.Tightening = {
      ruleId: Rule.RuleId.make("r-policy"),
      ruleName: "Warpgate approval",
      ruleDescription: "",
      contextId: null,
      contextName: null,
      owner: Rule.Owner.cases.User.make({}),
      matched: {},
      policy: { default: "ask", tools: {} },
    };

    const selection = emptySelection({
      selected: [
        // Mixed-kind VCS bundle with 5 items (> 3) -> collapses on bundle node, NOT split by kind
        makeEntry(makeResource("github", "GitHub", "mcp_server"), [vcsStep], { connections: ["default"] }),
        makeEntry(makeResource("git-id", "Git identity", "instructions"), [vcsStep]),
        makeEntry(makeResource("worktrees", "Worktrees", "instructions"), [vcsStep]),
        makeEntry(makeResource("worktrunk", "worktrunk", "skill"), [vcsStep]),
        makeEntry(makeResource("sync-branch", "sync-branch", "skill"), [vcsStep]),
        // Small Infra bundle with 2 items (<= 3), one of which is policy-tightened -> auto-expanded
        makeEntry(makeResource("ssh", "SSH access", "instructions"), [infraStep]),
        makeEntry(makeResource("warpgate", "Warpgate", "mcp_server"), [infraStep], {
          connections: ["default"],
          tightenings: [tightening],
        }),
      ],
    });

    const rules = [
      makeRule("r-global", "Global defaults"),
      makeRule("r-policy", "Warpgate approval"),
      makeRule("r-disabled", "Disabled guard", false),
      makeRule("r-unmatched", "Work only", true),
    ];

    const graph = buildExplainFlow(selection, rules, names, { expandedGroups: new Set(), showSkipped: false });

    const vcsBundle = graph.nodesById.get("via:bundle:vcs");
    expect(vcsBundle?.expandable).toBe(true);
    expect(vcsBundle?.expanded).toBe(false);
    expect(vcsBundle?.expandableCount).toBe(5);
    expect(vcsBundle?.items?.map((item) => item.id)).toEqual([
      "github",
      "git-id",
      "worktrees",
      "sync-branch",
      "worktrunk",
    ]);

    // Collapsed VCS resources are hidden until expanded; Infra resources stay visible
    expect(graph.nodesById.has("res:github")).toBe(false);
    expect(graph.nodesById.has("res:worktrunk")).toBe(false);
    expect(graph.nodesById.has("res:ssh")).toBe(true);
    expect(graph.nodesById.has("res:warpgate")).toBe(true);

    // Policy-only rule gets policy tone and wires directly to the tightened resource
    const policyRule = graph.nodesById.get("rule:r-policy");
    expect(policyRule?.tone).toBe("policy");
    expect(graph.edges.some((e) => e.from === "rule:r-policy" && e.to === "res:warpgate" && e.kind === "tighten")).toBe(
      true,
    );

    // Collapsed item still has a complete trace up to its bundle node
    const trace = graph.traceByResourceId.get("github");
    expect(trace?.nodeIds.has("ctx:global")).toBe(true);
    expect(trace?.nodeIds.has("rule:r-global")).toBe(true);
    expect(trace?.nodeIds.has("via:bundle:vcs")).toBe(true);

    // Skipped rules counted when hidden, and rendered when showSkipped is enabled
    expect(graph.skippedCount).toBe(2);
    expect(graph.nodesById.has("rule:r-disabled")).toBe(false);

    const withSkipped = buildExplainFlow(selection, rules, names, { expandedGroups: new Set(), showSkipped: true });
    expect(withSkipped.nodesById.get("rule:r-disabled")?.tone).toBe("skipped");
    expect(withSkipped.nodesById.get("rule:r-unmatched")?.tone).toBe("skipped");
  });

  it("centers multiple expanded grids vertically on their parent bundles with zero overlaps", () => {
    const vcsStep = makeStep("r-global", "Global defaults", { bundleId: "vcs" });
    const t3Step = makeStep("r-global", "Global defaults", { bundleId: "t3code" });

    const selection = emptySelection({
      selected: [
        ...Array.from({ length: 10 }, (_, i) =>
          makeEntry(makeResource(`vcs-${i}`, `VCS item ${i}`, i === 0 ? "mcp_server" : "skill"), [vcsStep]),
        ),
        ...Array.from({ length: 6 }, (_, i) =>
          makeEntry(makeResource(`t3-${i}`, `T3 item ${i}`, i === 0 ? "instructions" : "skill"), [t3Step]),
        ),
      ],
    });

    const rules = [makeRule("r-global", "Global defaults")];
    const graph = buildExplainFlow(selection, rules, names, {
      expandedGroups: new Set(["via:bundle:vcs", "via:bundle:t3code"]),
      showSkipped: false,
    });

    // Global minY normalized to 0
    const minY = Math.min(...[...graph.positions.values()].map((p) => p.y));
    expect(minY).toBe(0);

    // Each expanded bundle is centered vertically on its grid children
    for (const bundleId of ["via:bundle:vcs", "via:bundle:t3code"]) {
      const bundleNode = graph.nodesById.get(bundleId);
      const bundlePos = graph.positions.get(bundleId);
      expect(bundleNode).toBeDefined();
      expect(bundlePos).toBeDefined();
      const children = graph.nodes.filter((n) => n.fromGroupId === bundleId);
      expect(children.length).toBeGreaterThan(0);

      const childTops = children.map((c) => graph.positions.get(c.id)?.y ?? 0);
      const childBottoms = children.map((c) => (graph.positions.get(c.id)?.y ?? 0) + c.height);
      const gridCenter = (Math.min(...childTops) + Math.max(...childBottoms)) / 2;
      const bundleCenter = (bundlePos?.y ?? 0) + (bundleNode?.height ?? 0) / 2;
      expect(Math.abs(bundleCenter - gridCenter)).toBeLessThan(0.5);
    }

    // Zero overlaps between the two expanded grids
    const vcsBottom = Math.max(
      ...graph.nodes
        .filter((n) => n.fromGroupId === "via:bundle:vcs")
        .map((n) => (graph.positions.get(n.id)?.y ?? 0) + n.height),
    );
    const t3Top = Math.min(
      ...graph.nodes.filter((n) => n.fromGroupId === "via:bundle:t3code").map((n) => graph.positions.get(n.id)?.y ?? 0),
    );
    expect(t3Top).toBeGreaterThan(vcsBottom);

    // connectedSubgraph for one expanded leaf traces upstream without pulling in sibling leaves
    const leafSubgraph = connectedSubgraph("res:vcs-0", graph.edges);
    expect(leafSubgraph.nodeIds.has("res:vcs-0")).toBe(true);
    expect(leafSubgraph.nodeIds.has("via:bundle:vcs")).toBe(true);
    expect(leafSubgraph.nodeIds.has("rule:r-global")).toBe(true);
    expect(leafSubgraph.nodeIds.has("ctx:global")).toBe(true);
    expect(leafSubgraph.nodeIds.has("res:vcs-1")).toBe(false);
    expect(leafSubgraph.nodeIds.has("res:t3-0")).toBe(false);
  });

  it("populates resource card previews from skill description, instruction text, and MCP server URL", () => {
    const infraStep = makeStep("r-global", "Global defaults", { bundleId: "infra" });
    const selection = emptySelection({
      selected: [
        makeEntry(
          makeResource("ssh", "SSH access", "instructions", {
            content: "Use warpgate tickets for SSH.\n\n\nNever copy keys.",
          }),
          [infraStep],
        ),
        makeEntry(makeResource("wt", "worktrunk", "skill", { description: "Manage git worktrees cleanly via wt." }), [
          infraStep,
        ]),
        makeEntry(makeResource("warpgate", "Warpgate", "mcp_server"), [infraStep]),
      ],
    });

    const graph = buildExplainFlow(selection, [makeRule("r-global", "Global defaults")], names, {
      expandedGroups: new Set(),
      showSkipped: false,
    });

    const instr = graph.nodesById.get("res:ssh");
    expect(instr?.preview).toBe("Use warpgate tickets for SSH.\n\nNever copy keys.");
    expect(instr?.previewMono).toBeUndefined();

    const skill = graph.nodesById.get("res:wt");
    expect(skill?.preview).toBe("Manage git worktrees cleanly via wt.");
    expect(skill?.previewMono).toBeUndefined();

    const mcp = graph.nodesById.get("res:warpgate");
    expect(mcp?.preview).toBe("mcp.example.com/warpgate");
    expect(mcp?.previewMono).toBe(true);
  });

  describe("dormant targets of unmatched rules", () => {
    const github = makeResource("github", "GitHub", "mcp_server");
    const gitlab = makeResource("gitlab", "GitLab", "mcp_server");
    const slack = makeResource("slack", "Slack", "mcp_server");
    const comms = makeBundle("comms", "Comms", [resourceItem("gitlab"), resourceItem("slack"), resourceItem("github")]);
    const selection = emptySelection({
      selected: [makeEntry(github, [makeStep("r-global", "Global defaults")])],
    });
    const bbRule: Rule.Rule = {
      ...makeRule("r-bb", "Client BB"),
      when: { path: ["/work/acme/bb"] },
      on: [Bundle.Item.cases.Bundle.make({ bundleId: Bundle.BundleId.make("comms") })],
    };
    const rules = [makeRule("r-global", "Global defaults"), bbRule];
    const catalog = { resources: [github, gitlab, slack], bundles: [comms] };

    it("draws what an unmatched rule would turn on as a dormant chain, reusing resources already shown", () => {
      const graph = buildExplainFlow(selection, rules, names, {
        expandedGroups: new Set(),
        showSkipped: true,
        catalog,
      });

      expect(graph.nodesById.get("ctx:inline:r-bb")?.tone).toBe("dormant");
      expect(graph.nodesById.get("ctx:inline:r-bb")?.matched).toEqual({ path: ["/work/acme/bb"] });
      expect(graph.nodesById.get("rule:r-bb")?.tone).toBe("skipped");
      expect(graph.nodesById.get("via:bundle:comms")?.tone).toBe("dormant");
      expect(graph.nodesById.get("res:gitlab")?.tone).toBe("dormant");
      expect(graph.nodesById.get("res:slack")?.tone).toBe("dormant");

      const dormantEdge = (from: string, to: string) =>
        graph.edges.some((edge) => edge.from === from && edge.to === to && edge.kind === "dormant");
      expect(dormantEdge("ctx:inline:r-bb", "rule:r-bb")).toBe(true);
      expect(dormantEdge("rule:r-bb", "via:bundle:comms")).toBe(true);
      expect(dormantEdge("via:bundle:comms", "res:gitlab")).toBe(true);
      expect(dormantEdge("via:bundle:comms", "res:slack")).toBe(true);

      // GitHub is already selected: one card, still active, with a dormant edge from the bundle
      expect(graph.nodes.filter((node) => node.id === "res:github")).toHaveLength(1);
      expect(graph.nodesById.get("res:github")?.tone).toBe("default");
      expect(dormantEdge("via:bundle:comms", "res:github")).toBe(true);

      // Dormant resources are not part of the selection
      expect(graph.entriesById.has("gitlab")).toBe(false);
      expect(graph.traceByResourceId.has("gitlab")).toBe(false);

      // Hovering a dormant resource traces back to the rule and its conditions
      const sub = connectedSubgraph("res:gitlab", graph.edges);
      expect(sub.nodeIds.has("ctx:inline:r-bb")).toBe(true);
      expect(sub.nodeIds.has("rule:r-bb")).toBe(true);

      // Dormant cards are laid out without colliding with live ones
      const rects = graph.nodes.map((node) => {
        const pos = graph.positions.get(node.id) ?? { x: 0, y: 0 };
        return { id: node.id, x: pos.x, y: pos.y, w: node.width, h: node.height };
      });
      for (const a of rects) {
        for (const b of rects) {
          const overlaps = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
          expect(a.id === b.id || !overlaps, `${a.id} overlaps ${b.id}`).toBe(true);
        }
      }
    });

    it("hides the dormant chain with the skipped rules", () => {
      const graph = buildExplainFlow(selection, rules, names, {
        expandedGroups: new Set(),
        showSkipped: false,
        catalog,
      });
      expect(graph.nodesById.has("res:gitlab")).toBe(false);
      expect(graph.nodesById.has("via:bundle:comms")).toBe(false);
      expect(graph.edges.some((edge) => edge.kind === "dormant")).toBe(false);
    });

    it("collapses large dormant labels and resolves named contexts", () => {
      const labeled = Array.from({ length: 5 }, (_, i) => ({
        ...makeResource(`tool-${i}`, `Tool ${i}`, "skill"),
        labels: ["work"],
      }));
      const workRule: Rule.Rule = {
        ...makeRule("r-work", "Work tools"),
        contextId: NamedContext.ContextId.make("work"),
        on: [Bundle.Item.cases.Label.make({ label: "work" })],
      };
      const options = {
        showSkipped: true,
        catalog: { resources: [github, ...labeled], bundles: [] },
      };
      const allRules = [makeRule("r-global", "Global defaults"), workRule];

      const collapsed = buildExplainFlow(selection, allRules, names, { ...options, expandedGroups: new Set() });
      expect(collapsed.nodesById.get("ctx:work")?.title).toBe("Work workspace");
      expect(collapsed.nodesById.get("ctx:work")?.tone).toBe("dormant");
      const label = collapsed.nodesById.get("via:label:work");
      expect(label?.tone).toBe("dormant");
      expect(label?.expandable).toBe(true);
      expect(label?.expanded).toBe(false);
      expect(label?.expandableCount).toBe(5);
      expect(collapsed.collapsibleGroupKeys).toContain("via:label:work");
      expect(collapsed.nodes.some((node) => node.id.startsWith("res:tool-"))).toBe(false);

      const expanded = buildExplainFlow(selection, allRules, names, {
        ...options,
        expandedGroups: new Set(["via:label:work"]),
      });
      const children = expanded.nodes.filter((node) => node.fromGroupId === "via:label:work");
      expect(children).toHaveLength(5);
      expect(children.every((node) => node.tone === "dormant")).toBe(true);
    });
  });
});
