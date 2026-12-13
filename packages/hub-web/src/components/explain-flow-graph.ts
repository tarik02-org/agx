/**
 * Pure purpose-grouped graph builder and deterministic 4-column layered layout for the fullscreen Explain Flow diagram:
 *
 *   Column 0: Contexts (Global + all matched Named Contexts / inline conditions)
 *   Column 1: Rules (matched rules + optional unmatched/disabled rules)
 *   Column 2: Bundles & Labels (user-defined purpose groups; collapsible when holding > 3 bulk resources)
 *   Column 3: Resources (small groups <= 3 and cross-cutting/tightened/excluded resources always visible;
 *             larger purpose bundles/labels expand in-place to the right as vertically-centered 2D card grids,
 *             spreading sibling bands and upstream parents apart cleanly with zero collisions)
 */
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import * as Match from "effect/Match";
import { policyText } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { resourceLabel } from "#/components/skill-name.tsx";

export type FlowColumn = "context" | "rule" | "via" | "resource";

export type FlowEdgeKind = "add" | "request" | "remove" | "tighten";

export type FlowNodeEntity =
  | { readonly kind: "context"; readonly id: string }
  | { readonly kind: "rule"; readonly id: string; readonly skippedReason?: "disabled" | "unmatched" | undefined }
  | { readonly kind: "bundle"; readonly id: string }
  | { readonly kind: "label"; readonly label: string }
  | { readonly kind: "resource"; readonly id: string; readonly resourceKind: Resource.ResourceKind };

export interface FlowGroupItem {
  readonly id: string;
  readonly title: string;
  readonly resourceKind: Resource.ResourceKind;
}

export interface FlowNode {
  readonly id: string;
  readonly column: FlowColumn;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly preview?: string | undefined;
  readonly previewMono?: boolean | undefined;
  readonly badge?: string | undefined;
  readonly connections?: ReadonlyArray<string> | undefined;
  readonly tone?: "default" | "policy" | "remove" | "request" | "skipped" | undefined;
  readonly count: number;
  readonly resourceIds: ReadonlySet<string>;
  readonly matched?: Rule.Conditions | undefined;
  readonly entity: FlowNodeEntity;
  readonly expandable?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  readonly expandableCount?: number | undefined;
  readonly items?: ReadonlyArray<FlowGroupItem> | undefined;
  readonly fromGroupId?: string | undefined;
  readonly width: number;
  readonly height: number;
}

export interface FlowEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: FlowEdgeKind;
  readonly label?: string | undefined;
  readonly resourceIds: ReadonlySet<string>;
}

export interface ResourceEntryRef {
  readonly entry: Selection.Entry;
  readonly bucket: "selected" | "requestable" | "excluded";
}

export interface FlowSubgraph {
  readonly nodeIds: ReadonlySet<string>;
  readonly edgeIds: ReadonlySet<string>;
}

export interface LayoutPosition {
  readonly x: number;
  readonly y: number;
}

export interface ExplainFlowGraph {
  readonly nodes: ReadonlyArray<FlowNode>;
  readonly edges: ReadonlyArray<FlowEdge>;
  readonly positions: ReadonlyMap<string, LayoutPosition>;
  readonly columnXs: Readonly<Record<FlowColumn, number>>;
  readonly columnWidths: Readonly<Record<FlowColumn, number>>;
  readonly columnCounts: Readonly<Record<FlowColumn, number>>;
  readonly skippedCount: number;
  readonly collapsibleGroupKeys: ReadonlyArray<string>;
  readonly nodesById: ReadonlyMap<string, FlowNode>;
  readonly entriesById: ReadonlyMap<string, ResourceEntryRef>;
  readonly traceByResourceId: ReadonlyMap<string, FlowSubgraph>;
}

interface MutableNode {
  readonly id: string;
  readonly column: FlowColumn;
  readonly title: string;
  subtitle?: string | undefined;
  preview?: string | undefined;
  previewMono?: boolean | undefined;
  badge?: string | undefined;
  connections?: ReadonlyArray<string> | undefined;
  tone?: FlowNode["tone"];
  readonly resourceIds: Set<string>;
  matched?: Rule.Conditions | undefined;
  readonly entity: FlowNodeEntity;
  expandable?: boolean | undefined;
  expanded?: boolean | undefined;
  expandableCount?: number | undefined;
  items?: Map<string, FlowGroupItem> | undefined;
  fromGroupId?: string | undefined;
  width?: number | undefined;
}

interface MutableEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: FlowEdgeKind;
  label?: string | undefined;
  readonly resourceIds: Set<string>;
}

const AUTO_EXPAND_LIMIT = 3;
const COLUMN_WIDTH = 252;
const RESOURCE_BASE_WIDTH = 276;
const COLUMN_GAP = 84;
const ITEM_GAP = 10;
const ROW_GAP = 16;
const CLUSTER_GAP = 28;
const GRID_CARD_WIDTH = 256;
const GRID_CARD_HEIGHT = 82;
const GRID_GAP_X = 16;
const GRID_GAP_Y = 12;

const gridColsForCount = (count: number): number => {
  if (count <= 4) {
    return 2;
  }
  if (count <= 12) {
    return 3;
  }
  return 4;
};

const resourcePreview = (
  resource: Resource.Resource,
): { readonly text?: string | undefined; readonly mono?: boolean | undefined } => {
  const desc = resource.description.trim();
  return Resource.ResourceSpec.match(resource.spec, {
    Skill: () => (desc !== "" ? { text: desc } : {}),
    Instructions: (spec) => {
      const content = spec.content.trim().replaceAll(/\n{3,}/g, "\n\n");
      return content !== "" ? { text: content } : desc !== "" ? { text: desc } : {};
    },
    McpServer: (spec) => (desc !== "" ? { text: desc } : { text: spec.url.replace(/^https?:\/\//, ""), mono: true }),
    Prompt: (spec) => {
      if (desc !== "") {
        return { text: desc };
      }
      const tpl = spec.template.trim().replaceAll(/\n{3,}/g, "\n\n");
      return tpl !== "" ? { text: tpl } : {};
    },
  });
};

const kindRank: Readonly<Record<Resource.ResourceKind, number>> = {
  mcp_server: 0,
  instructions: 1,
  skill: 2,
  prompt: 3,
};

const kindShort: Readonly<Record<Resource.ResourceKind, string>> = {
  mcp_server: "MCP",
  skill: "skill",
  instructions: "instructions",
  prompt: "prompt",
};

const edgePriority: Readonly<Record<FlowEdgeKind, number>> = {
  remove: 4,
  tighten: 3,
  request: 2,
  add: 1,
};

const stepEdgeKind = (action: Rule.Action): FlowEdgeKind =>
  Match.value(action).pipe(
    Match.when("add", () => "add" as const),
    Match.when("request", () => "request" as const),
    Match.when("remove", () => "remove" as const),
    Match.exhaustive,
  );

/**
 * Pool Adjacent Violators Algorithm (1D isotonic regression):
 * finds exact L2-optimal non-overlapping node tops closest to `desiredCenters` while preserving column order.
 */
const solveAlignedTops = (
  heights: ReadonlyArray<number>,
  gapsBefore: ReadonlyArray<number>,
  desiredCenters: ReadonlyArray<number>,
): ReadonlyArray<number> => {
  const n = heights.length;
  if (n === 0) {
    return [];
  }
  const offsets: Array<number> = [0];
  for (let i = 1; i < n; i += 1) {
    const prevOffset = offsets[i - 1] ?? 0;
    const prevHeight = heights[i - 1] ?? 0;
    const gap = gapsBefore[i] ?? ROW_GAP;
    offsets.push(prevOffset + prevHeight + gap);
  }

  interface Block {
    readonly start: number;
    end: number;
    sum: number;
    count: number;
  }
  const blocks: Array<Block> = [];
  for (let i = 0; i < n; i += 1) {
    const targetShift = (desiredCenters[i] ?? 0) - (heights[i] ?? 0) / 2 - (offsets[i] ?? 0);
    blocks.push({ start: i, end: i, sum: targetShift, count: 1 });
    while (blocks.length >= 2) {
      const curr = blocks.at(-1);
      const prev = blocks.at(-2);
      if (curr === undefined || prev === undefined || prev.sum / prev.count <= curr.sum / curr.count) {
        break;
      }
      blocks.pop();
      prev.end = curr.end;
      prev.sum += curr.sum;
      prev.count += curr.count;
    }
  }

  const tops: Array<number> = Array.from({ length: n }, () => 0);
  for (const block of blocks) {
    const shift = block.sum / block.count;
    for (let i = block.start; i <= block.end; i += 1) {
      tops[i] = (offsets[i] ?? 0) + shift;
    }
  }
  return tops;
};

const estimatedHeight = (node: {
  readonly entity: FlowNodeEntity;
  readonly fromGroupId?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly preview?: string | undefined;
  readonly previewMono?: boolean | undefined;
  readonly badge?: string | undefined;
  readonly connections?: ReadonlyArray<string> | undefined;
  readonly matched?: Rule.Conditions | undefined;
  readonly expandable?: boolean | undefined;
}): number => {
  if (node.entity.kind === "resource") {
    if (node.fromGroupId !== undefined) {
      return GRID_CARD_HEIGHT;
    }
    let height = 36;
    if (node.subtitle !== undefined || (node.connections?.length ?? 0) > 1) {
      height += 20;
    }
    if (node.preview !== undefined) {
      height += node.previewMono === true ? 18 : 34;
    }
    return height;
  }
  let height = 46;
  if (node.subtitle !== undefined || node.badge !== undefined || (node.connections?.length ?? 0) > 0) {
    height += 20;
  }
  if (node.matched !== undefined && Rule.conditionCount(node.matched) > 0) {
    height += 26;
  }
  if (node.expandable === true) {
    height += 28;
  }
  return height;
};

const compareResourceNodes = (a: FlowNode, b: FlowNode): number => {
  const aRank = a.entity.kind === "resource" ? kindRank[a.entity.resourceKind] : 99;
  const bRank = b.entity.kind === "resource" ? kindRank[b.entity.resourceKind] : 99;
  return aRank - bRank || a.title.localeCompare(b.title);
};

export interface BuildExplainFlowOptions {
  readonly expandedGroups: ReadonlySet<string>;
  readonly showSkipped: boolean;
}

export type FlowNames = Pick<Names, "bundleName" | "contextName">;

export const buildExplainFlow = (
  selection: Selection.Selection,
  allRules: ReadonlyArray<Rule.Rule>,
  names: FlowNames,
  options: BuildExplainFlowOptions,
): ExplainFlowGraph => {
  const nodes = new Map<string, MutableNode>();
  const edges = new Map<string, MutableEdge>();
  const entriesById = new Map<string, ResourceEntryRef>();
  const traceByResourceId = new Map<string, { readonly nodeIds: Set<string>; readonly edgeIds: Set<string> }>();
  const rulesById = new Map<string, Rule.Rule>(allRules.map((rule) => [rule.id, rule]));
  const firedRuleIds = new Set<string>();
  const ruleHasTargets = new Set<string>();
  const ruleHasTightenings = new Set<string>();

  const ensureNode = (spec: Omit<MutableNode, "resourceIds">): MutableNode => {
    const existing = nodes.get(spec.id);
    if (existing !== undefined) {
      if (existing.matched === undefined && spec.matched !== undefined) {
        existing.matched = spec.matched;
      }
      return existing;
    }
    const created: MutableNode = { ...spec, resourceIds: new Set<string>() };
    nodes.set(spec.id, created);
    return created;
  };

  const link = (from: string, to: string, kind: FlowEdgeKind, resourceId: string, label?: string): string => {
    const id = `${from}->${to}:${kind === "tighten" ? "tighten" : "sel"}`;
    const existing = edges.get(id);
    if (existing !== undefined) {
      existing.resourceIds.add(resourceId);
      if (edgePriority[kind] > edgePriority[existing.kind]) {
        edges.set(id, { ...existing, kind, label: label ?? existing.label });
      }
    } else {
      edges.set(id, { id, from, to, kind, label, resourceIds: new Set([resourceId]) });
    }
    return id;
  };

  const recordTrace = (resourceId: string, nodeIds: ReadonlyArray<string>, edgeIds: ReadonlyArray<string>) => {
    let trace = traceByResourceId.get(resourceId);
    if (trace === undefined) {
      trace = { nodeIds: new Set(), edgeIds: new Set() };
      traceByResourceId.set(resourceId, trace);
    }
    for (const nodeId of nodeIds) {
      trace.nodeIds.add(nodeId);
    }
    for (const edgeId of edgeIds) {
      trace.edgeIds.add(edgeId);
    }
  };

  const contextNodeFor = (
    contextId: string | null,
    contextName: string | null,
    matched: Rule.Conditions,
    ruleId: string,
  ): MutableNode => {
    if (contextId !== null) {
      return ensureNode({
        id: `ctx:${contextId}`,
        column: "context",
        title: contextName ?? names.contextName(contextId),
        matched: Rule.conditionCount(matched) > 0 ? matched : undefined,
        entity: { kind: "context", id: contextId },
      });
    }
    if (Rule.conditionCount(matched) > 0) {
      return ensureNode({
        id: `ctx:inline:${ruleId}`,
        column: "context",
        title: "Inline conditions",
        matched,
        entity: { kind: "context", id: `inline:${ruleId}` },
      });
    }
    return ensureNode({
      id: "ctx:global",
      column: "context",
      title: "Global",
      subtitle: "Applies everywhere",
      entity: { kind: "context", id: "global" },
    });
  };

  const ruleNodeFor = (ruleId: string, ruleName: string, ruleDescription: string): MutableNode => {
    const stored = rulesById.get(ruleId);
    const priorityBadge =
      stored !== undefined && stored.priority !== 0
        ? `p${stored.priority > 0 ? `+${stored.priority}` : stored.priority}`
        : undefined;
    return ensureNode({
      id: `rule:${ruleId}`,
      column: "rule",
      title: ruleName,
      subtitle: ruleDescription === "" ? undefined : ruleDescription,
      badge: priorityBadge,
      entity: { kind: "rule", id: ruleId },
    });
  };

  const buckets: ReadonlyArray<{
    readonly bucket: "selected" | "requestable" | "excluded";
    readonly entries: ReadonlyArray<Selection.Entry>;
  }> = [
    { bucket: "selected", entries: selection.selected },
    { bucket: "requestable", entries: selection.requestable },
    { bucket: "excluded", entries: selection.excluded },
  ];

  // First pass: index entries and count bulk resources per purpose parent (bundle, label, or direct rule)
  // rather than splitting by resource type. Resources with policy tightenings, non-selected states, or multiple
  // rules always stay individually visible so cross-cutting edges remain clear.
  const bulkGroupMembers = new Map<string, Set<string>>();
  for (const { bucket, entries } of buckets) {
    for (const entry of entries) {
      entriesById.set(entry.resource.id, { entry, bucket });
      const alwaysIndividual = bucket !== "selected" || entry.tightenings.length > 0 || entry.steps.length > 1;
      if (alwaysIndividual) {
        continue;
      }
      for (const step of entry.steps) {
        const firstBundle = step.via[0];
        const parentId =
          firstBundle !== undefined
            ? `via:bundle:${firstBundle}`
            : step.label !== null
              ? `via:label:${step.label}`
              : `rule:${step.ruleId}`;
        let set = bulkGroupMembers.get(parentId);
        if (set === undefined) {
          set = new Set();
          bulkGroupMembers.set(parentId, set);
        }
        set.add(entry.resource.id);
      }
    }
  }

  const collapsibleGroupKeys: Array<string> = [];
  for (const [groupKey, members] of bulkGroupMembers) {
    if (members.size > AUTO_EXPAND_LIMIT) {
      collapsibleGroupKeys.push(groupKey);
    }
  }

  const ensureResourceNode = (
    entry: Selection.Entry,
    bucket: "selected" | "requestable" | "excluded",
    fromGroupId?: string,
  ) => {
    const resource = entry.resource;
    const resourceKind = Resource.kindOf(resource.spec);
    const nonDefaultConnections = Resource.ResourceSpec.guards.McpServer(resource.spec)
      ? entry.connections.filter((c) => c !== Resource.defaultConnection)
      : [];
    const tone: FlowNode["tone"] =
      bucket === "excluded"
        ? "remove"
        : bucket === "requestable"
          ? "request"
          : entry.tightenings.length > 0
            ? "policy"
            : "default";
    const badge =
      bucket === "excluded"
        ? "excluded"
        : bucket === "requestable"
          ? "on request"
          : entry.tightenings.length > 0
            ? "policy tightened"
            : kindShort[resourceKind];
    const preview = resourcePreview(resource);
    const node = ensureNode({
      id: `res:${resource.id}`,
      column: "resource",
      title: resourceLabel(resource),
      subtitle:
        entry.tightenings.length > 0 ? entry.tightenings.map((t) => policyText(t.policy)).join(" · ") : undefined,
      preview: preview.text,
      previewMono: preview.mono,
      badge: fromGroupId === undefined ? badge : kindShort[resourceKind],
      connections: nonDefaultConnections.length > 0 ? nonDefaultConnections : undefined,
      tone,
      fromGroupId,
      width: fromGroupId === undefined ? RESOURCE_BASE_WIDTH : GRID_CARD_WIDTH,
      entity: { kind: "resource", id: resource.id, resourceKind },
    });
    node.resourceIds.add(resource.id);
    return node;
  };

  // Second pass: create nodes & edges.
  for (const { bucket, entries } of buckets) {
    for (const entry of entries) {
      const resourceId = entry.resource.id;
      const resourceKind = Resource.kindOf(entry.resource.spec);
      const alwaysIndividual = bucket !== "selected" || entry.tightenings.length > 0 || entry.steps.length > 1;

      for (const step of entry.steps) {
        firedRuleIds.add(step.ruleId);
        ruleHasTargets.add(step.ruleId);

        const ctxNode = contextNodeFor(step.contextId, step.contextName, step.matched, step.ruleId);
        const rNode = ruleNodeFor(step.ruleId, step.ruleName, step.ruleDescription);

        const firstBundle = step.via[0];
        const viaNode =
          firstBundle !== undefined
            ? ensureNode({
                id: `via:bundle:${firstBundle}`,
                column: "via",
                title: names.bundleName(firstBundle),
                badge: "bundle",
                entity: { kind: "bundle", id: firstBundle },
              })
            : step.label !== null
              ? ensureNode({
                  id: `via:label:${step.label}`,
                  column: "via",
                  title: step.label,
                  badge: "label",
                  entity: { kind: "label", label: step.label },
                })
              : null;

        const parentNode = viaNode ?? rNode;
        const membersCount = bulkGroupMembers.get(parentNode.id)?.size ?? 0;
        const isCollapsible = !alwaysIndividual && membersCount > AUTO_EXPAND_LIMIT;
        const isExpanded = isCollapsible && options.expandedGroups.has(parentNode.id);

        ctxNode.resourceIds.add(resourceId);
        rNode.resourceIds.add(resourceId);
        if (viaNode !== null) {
          viaNode.resourceIds.add(resourceId);
        }

        const edgeKind = stepEdgeKind(step.action);
        const e1 = link(ctxNode.id, rNode.id, edgeKind, resourceId);
        const baseNodeIds = viaNode !== null ? [ctxNode.id, rNode.id, viaNode.id] : [ctxNode.id, rNode.id];
        const baseEdgeIds = viaNode !== null ? [e1, link(rNode.id, viaNode.id, edgeKind, resourceId)] : [e1];

        if (isCollapsible) {
          parentNode.expandable = true;
          parentNode.expanded = isExpanded;
          parentNode.expandableCount = membersCount;
          parentNode.items ??= new Map<string, FlowGroupItem>();
          parentNode.items.set(resourceId, {
            id: resourceId,
            title: resourceLabel(entry.resource),
            resourceKind,
          });

          if (isExpanded) {
            const childNode = ensureResourceNode(entry, bucket, parentNode.id);
            const eChild = link(parentNode.id, childNode.id, edgeKind, resourceId);
            recordTrace(resourceId, [...baseNodeIds, childNode.id], [...baseEdgeIds, eChild]);
          } else {
            recordTrace(resourceId, baseNodeIds, baseEdgeIds);
          }
        } else {
          const targetNode = ensureResourceNode(entry, bucket);
          const eLeaf = link(parentNode.id, targetNode.id, edgeKind, resourceId);
          recordTrace(resourceId, [...baseNodeIds, targetNode.id], [...baseEdgeIds, eLeaf]);
        }
      }

      for (const tightening of entry.tightenings) {
        firedRuleIds.add(tightening.ruleId);
        ruleHasTightenings.add(tightening.ruleId);

        const ctxNode = contextNodeFor(
          tightening.contextId,
          tightening.contextName,
          tightening.matched,
          tightening.ruleId,
        );
        const rNode = ruleNodeFor(tightening.ruleId, tightening.ruleName, tightening.ruleDescription);
        const targetNode = ensureResourceNode(entry, bucket);

        ctxNode.resourceIds.add(resourceId);
        rNode.resourceIds.add(resourceId);

        const e1 = link(ctxNode.id, rNode.id, "tighten", resourceId);
        const e2 = link(rNode.id, targetNode.id, "tighten", resourceId, policyText(tightening.policy));
        recordTrace(resourceId, [ctxNode.id, rNode.id, targetNode.id], [e1, e2]);
      }
    }
  }

  // Style policy-only rules distinctly.
  for (const ruleId of firedRuleIds) {
    const node = nodes.get(`rule:${ruleId}`);
    if (node !== undefined && ruleHasTightenings.has(ruleId) && !ruleHasTargets.has(ruleId)) {
      node.tone = "policy";
      node.badge = node.badge === undefined ? "policy" : `${node.badge} · policy`;
    }
  }

  // Skipped (disabled / unmatched) rules.
  const skippedRules = allRules.flatMap((rule) =>
    firedRuleIds.has(rule.id) ? [] : [{ rule, reason: rule.enabled ? ("unmatched" as const) : ("disabled" as const) }],
  );

  if (options.showSkipped) {
    for (const { rule, reason } of skippedRules) {
      ensureNode({
        id: `rule:${rule.id}`,
        column: "rule",
        title: rule.name,
        subtitle: rule.description === "" ? undefined : rule.description,
        badge: reason === "disabled" ? "disabled" : "didn't match",
        tone: "skipped",
        entity: { kind: "rule", id: rule.id, skippedReason: reason },
      });
    }
  }

  const allFlowNodes: Array<FlowNode> = [...nodes.values()].map((node) => {
    const items =
      node.items === undefined
        ? undefined
        : [...node.items.values()].toSorted(
            (a, b) => kindRank[a.resourceKind] - kindRank[b.resourceKind] || a.title.localeCompare(b.title),
          );
    const width = node.width ?? (node.column === "resource" ? RESOURCE_BASE_WIDTH : COLUMN_WIDTH);
    const height = estimatedHeight(node);
    return {
      id: node.id,
      column: node.column,
      title: node.title,
      subtitle: node.subtitle,
      preview: node.preview,
      previewMono: node.previewMono,
      badge: node.badge,
      connections: node.connections,
      tone: node.tone,
      count: node.resourceIds.size,
      resourceIds: node.resourceIds,
      matched: node.matched,
      entity: node.entity,
      expandable: node.expandable,
      expanded: node.expanded,
      expandableCount: node.expandableCount,
      items,
      fromGroupId: node.fromGroupId,
      width,
      height,
    };
  });

  const allFlowEdges = [...edges.values()];

  // Two-pass deterministic layered layout:
  //   1) Left-to-right barycenter ordering to minimize crossings.
  //   2) Band-based placement of Columns 3 & 4 (reserving each expanded grid's full height so grids center
  //      vertically on their parent card and multiple open groups push siblings apart cleanly without colliding),
  //      followed by right-to-left PAVA alignment of Rules and Contexts.
  const hasViaColumn = allFlowNodes.some((node) => node.column === "via");
  const stepX = COLUMN_WIDTH + COLUMN_GAP;
  const columnXs: Record<FlowColumn, number> = {
    context: 0,
    rule: stepX,
    via: stepX * 2,
    resource: hasViaColumn ? stepX * 3 : stepX * 2,
  };

  const ruleOrder = new Map<string, number>(allRules.map((rule, index) => [rule.id, index]));

  const byCol = (col: FlowColumn) => allFlowNodes.filter((node) => node.column === col);
  const contextCol = byCol("context").toSorted((a, b) => {
    if (a.id === "ctx:global") {
      return -1;
    }
    if (b.id === "ctx:global") {
      return 1;
    }
    return a.title.localeCompare(b.title);
  });

  const rankMap = (colNodes: ReadonlyArray<FlowNode>): Map<string, number> =>
    new Map(colNodes.map((node, index) => [node.id, index]));

  const incomingBarycenter = (
    nodeId: string,
    parentRanks: ReadonlyMap<string, number>,
    preferPrimary = false,
  ): number => {
    let primarySum = 0;
    let primaryCount = 0;
    let allSum = 0;
    let allCount = 0;
    for (const edge of allFlowEdges) {
      if (edge.to === nodeId) {
        const rank = parentRanks.get(edge.from);
        if (rank !== undefined) {
          allSum += rank;
          allCount += 1;
          if (edge.kind !== "tighten") {
            primarySum += rank;
            primaryCount += 1;
          }
        }
      }
    }
    if (preferPrimary && primaryCount > 0) {
      return primarySum / primaryCount;
    }
    return allCount === 0 ? Number.MAX_SAFE_INTEGER : allSum / allCount;
  };

  const primaryParentOf = (nodeId: string): string => {
    let fallback: string | undefined;
    for (const edge of allFlowEdges) {
      if (edge.to === nodeId) {
        if (edge.kind !== "tighten") {
          return edge.from;
        }
        fallback ??= edge.from;
      }
    }
    return fallback ?? "";
  };

  const ctxRanks = rankMap(contextCol);

  const ruleCol = byCol("rule").toSorted((a, b) => {
    const aSkipped = a.tone === "skipped" ? 1 : 0;
    const bSkipped = b.tone === "skipped" ? 1 : 0;
    if (aSkipped !== bSkipped) {
      return aSkipped - bSkipped;
    }
    const bcDiff = incomingBarycenter(a.id, ctxRanks) - incomingBarycenter(b.id, ctxRanks);
    if (Math.abs(bcDiff) > 0.01) {
      return bcDiff;
    }
    const ai = a.entity.kind === "rule" ? (ruleOrder.get(a.entity.id) ?? 9999) : 9999;
    const bi = b.entity.kind === "rule" ? (ruleOrder.get(b.entity.id) ?? 9999) : 9999;
    return ai - bi || a.title.localeCompare(b.title);
  });
  const ruleRanks = rankMap(ruleCol);

  const viaCol = byCol("via").toSorted((a, b) => {
    const bcDiff = incomingBarycenter(a.id, ruleRanks) - incomingBarycenter(b.id, ruleRanks);
    if (Math.abs(bcDiff) > 0.01) {
      return bcDiff;
    }
    return b.count - a.count || a.title.localeCompare(b.title);
  });

  // Partition Column 4 resources into individual cards and expanded grid cards grouped by primary parent.
  const individualByParent = new Map<string, Array<FlowNode>>();
  const gridByParent = new Map<string, Array<FlowNode>>();
  const allResourceNodes = byCol("resource");

  for (const node of allResourceNodes) {
    if (node.fromGroupId !== undefined) {
      let list = gridByParent.get(node.fromGroupId);
      if (list === undefined) {
        list = [];
        gridByParent.set(node.fromGroupId, list);
      }
      list.push(node);
    } else {
      const parent = primaryParentOf(node.id);
      let list = individualByParent.get(parent);
      if (list === undefined) {
        list = [];
        individualByParent.set(parent, list);
      }
      list.push(node);
    }
  }

  // Build ordered horizontal bands (each band is either a via bundle/label or a direct rule's Column 4 resources).
  interface Band {
    readonly sortRank: number;
    readonly subOrder: number;
    readonly viaNode?: FlowNode | undefined;
    readonly individual: ReadonlyArray<FlowNode>;
    readonly grid: ReadonlyArray<FlowNode>;
  }

  const bands: Array<Band> = [];
  const consumedParents = new Set<string>();

  for (let i = 0; i < viaCol.length; i += 1) {
    const viaNode = viaCol[i];
    if (viaNode === undefined) {
      continue;
    }
    consumedParents.add(viaNode.id);
    bands.push({
      sortRank: incomingBarycenter(viaNode.id, ruleRanks),
      subOrder: i,
      viaNode,
      individual: (individualByParent.get(viaNode.id) ?? []).toSorted(compareResourceNodes),
      grid: (gridByParent.get(viaNode.id) ?? []).toSorted(compareResourceNodes),
    });
  }

  for (let i = 0; i < ruleCol.length; i += 1) {
    const ruleNode = ruleCol[i];
    if (ruleNode === undefined) {
      continue;
    }
    const indiv = (individualByParent.get(ruleNode.id) ?? []).toSorted(compareResourceNodes);
    const grid = (gridByParent.get(ruleNode.id) ?? []).toSorted(compareResourceNodes);
    if (indiv.length > 0 || grid.length > 0) {
      consumedParents.add(ruleNode.id);
      bands.push({
        sortRank: i,
        subOrder: viaCol.length + i,
        individual: indiv,
        grid,
      });
    }
  }

  // Catch any remaining orphan resource nodes (e.g. tightened-only fallback).
  const orphanIndividual: Array<FlowNode> = [];
  for (const [parentId, list] of individualByParent) {
    if (!consumedParents.has(parentId)) {
      orphanIndividual.push(...list);
    }
  }
  if (orphanIndividual.length > 0) {
    bands.push({
      sortRank: Number.MAX_SAFE_INTEGER,
      subOrder: 0,
      individual: orphanIndividual.toSorted(compareResourceNodes),
      grid: [],
    });
  }

  bands.sort((a, b) => a.sortRank - b.sortRank || a.subOrder - b.subOrder);

  // Place bands top-to-bottom: each band centers both its Column 3 parent and Column 4 children around `bandCenter`.
  const positions = new Map<string, LayoutPosition>();
  const viaCenters = new Map<string, number>();
  const resourceCenters = new Map<string, number>();
  let cursorY = 0;

  for (let bIdx = 0; bIdx < bands.length; bIdx += 1) {
    const band = bands[bIdx];
    if (band === undefined) {
      continue;
    }
    if (bIdx > 0) {
      cursorY += CLUSTER_GAP;
    }

    const viaH = band.viaNode === undefined ? 0 : estimatedHeight(band.viaNode);

    let indivH = 0;
    for (let i = 0; i < band.individual.length; i += 1) {
      const node = band.individual[i];
      if (node !== undefined) {
        indivH += estimatedHeight(node) + (i > 0 ? ITEM_GAP : 0);
      }
    }

    const gridCols = band.grid.length > 0 ? gridColsForCount(band.grid.length) : 0;
    const gridRows = gridCols > 0 ? Math.ceil(band.grid.length / gridCols) : 0;
    const gridH = gridRows > 0 ? gridRows * GRID_CARD_HEIGHT + Math.max(0, gridRows - 1) * GRID_GAP_Y : 0;

    const col4H = indivH > 0 && gridH > 0 ? indivH + ITEM_GAP + gridH : indivH + gridH;
    const bandH = Math.max(viaH, col4H);
    const bandCenter = cursorY + bandH / 2;

    if (band.viaNode !== undefined) {
      positions.set(band.viaNode.id, { x: columnXs.via, y: bandCenter - viaH / 2 });
      viaCenters.set(band.viaNode.id, bandCenter);
    }

    let col4Y = bandCenter - col4H / 2;
    for (let i = 0; i < band.individual.length; i += 1) {
      const node = band.individual[i];
      if (node === undefined) {
        continue;
      }
      const h = estimatedHeight(node);
      positions.set(node.id, { x: columnXs.resource, y: col4Y });
      resourceCenters.set(node.id, col4Y + h / 2);
      col4Y += h + ITEM_GAP;
    }

    if (band.grid.length > 0 && gridCols > 0) {
      const gridTop = col4Y;
      for (let idx = 0; idx < band.grid.length; idx += 1) {
        const node = band.grid[idx];
        if (node === undefined) {
          continue;
        }
        const col = idx % gridCols;
        const row = Math.floor(idx / gridCols);
        const x = columnXs.resource + col * (GRID_CARD_WIDTH + GRID_GAP_X);
        const y = gridTop + row * (GRID_CARD_HEIGHT + GRID_GAP_Y);
        positions.set(node.id, { x, y });
        resourceCenters.set(node.id, y + GRID_CARD_HEIGHT / 2);
      }
    }

    cursorY += bandH;
  }

  const outgoingCenter = (nodeId: string, childCenters: ReadonlyMap<string, number>): number | undefined => {
    let primarySum = 0;
    let primaryCount = 0;
    let allSum = 0;
    let allCount = 0;
    for (const edge of allFlowEdges) {
      if (edge.from === nodeId) {
        const cy = childCenters.get(edge.to);
        if (cy !== undefined) {
          allSum += cy;
          allCount += 1;
          if (edge.kind !== "tighten") {
            primarySum += cy;
            primaryCount += 1;
          }
        }
      }
    }
    if (primaryCount > 0) {
      return primarySum / primaryCount;
    }
    return allCount === 0 ? undefined : allSum / allCount;
  };

  const placeAlignedColumn = (
    colNodes: ReadonlyArray<FlowNode>,
    x: number,
    childCenters: ReadonlyMap<string, number>,
    gap: number,
  ): Map<string, number> => {
    const centers = new Map<string, number>();
    const linked: Array<{ readonly node: FlowNode; readonly height: number; readonly desired: number }> = [];
    const unlinked: Array<{ readonly node: FlowNode; readonly height: number }> = [];

    for (const node of colNodes) {
      const height = estimatedHeight(node);
      const desired = outgoingCenter(node.id, childCenters);
      if (desired !== undefined) {
        linked.push({ node, height, desired });
      } else {
        unlinked.push({ node, height });
      }
    }

    let bottomY = 0;
    if (linked.length > 0) {
      const heights = linked.map((item) => item.height);
      const gapsBefore = linked.map((_, index) => (index === 0 ? 0 : gap));
      const desiredCenters = linked.map((item) => item.desired);
      const tops = solveAlignedTops(heights, gapsBefore, desiredCenters);
      for (let i = 0; i < linked.length; i += 1) {
        const item = linked[i];
        const top = tops[i] ?? 0;
        if (item !== undefined) {
          positions.set(item.node.id, { x, y: top });
          centers.set(item.node.id, top + item.height / 2);
          bottomY = Math.max(bottomY, top + item.height);
        }
      }
    }

    let extraY = linked.length > 0 ? bottomY + CLUSTER_GAP : 0;
    for (const item of unlinked) {
      positions.set(item.node.id, { x, y: extraY });
      centers.set(item.node.id, extraY + item.height / 2);
      extraY += item.height + gap;
    }

    return centers;
  };

  // Align Rules to their Bundles/Labels & direct/tightened Resources, then Contexts to Rules.
  const ruleDownstreamCenters = new Map<string, number>([...resourceCenters, ...viaCenters]);
  const ruleCenters = placeAlignedColumn(ruleCol, columnXs.rule, ruleDownstreamCenters, ROW_GAP);
  placeAlignedColumn(contextCol, columnXs.context, ruleCenters, ROW_GAP + 4);

  // Normalize global Y so the topmost node always sits at y = 0 directly below column headers.
  let minY = Number.POSITIVE_INFINITY;
  for (const pos of positions.values()) {
    if (pos.y < minY) {
      minY = pos.y;
    }
  }
  if (Number.isFinite(minY) && minY !== 0) {
    for (const [id, pos] of positions) {
      positions.set(id, { x: pos.x, y: pos.y - minY });
    }
  }

  const columnWidths: Record<FlowColumn, number> = {
    context: COLUMN_WIDTH,
    rule: COLUMN_WIDTH,
    via: COLUMN_WIDTH,
    resource: RESOURCE_BASE_WIDTH,
  };

  const nodesById = new Map<string, FlowNode>(allFlowNodes.map((node) => [node.id, node]));

  return {
    nodes: allFlowNodes,
    edges: allFlowEdges,
    positions,
    columnXs,
    columnWidths,
    columnCounts: {
      context: contextCol.length,
      rule: ruleCol.length,
      via: viaCol.length,
      resource: allResourceNodes.length,
    },
    skippedCount: skippedRules.length,
    collapsibleGroupKeys,
    nodesById,
    entriesById,
    traceByResourceId,
  };
};

/** Computes the full transitive upstream + downstream closure of `startNodeId` through `edges`. */
export const connectedSubgraph = (startNodeId: string, edges: ReadonlyArray<FlowEdge>): FlowSubgraph => {
  const nodeIds = new Set<string>([startNodeId]);
  const edgeIds = new Set<string>();

  const forwardQueue = [startNodeId];
  const seenForward = new Set<string>([startNodeId]);
  while (forwardQueue.length > 0) {
    const current = forwardQueue.shift();
    if (current === undefined) {
      break;
    }
    for (const edge of edges) {
      if (edge.from === current) {
        edgeIds.add(edge.id);
        nodeIds.add(edge.to);
        if (!seenForward.has(edge.to)) {
          seenForward.add(edge.to);
          forwardQueue.push(edge.to);
        }
      }
    }
  }

  const backwardQueue = [startNodeId];
  const seenBackward = new Set<string>([startNodeId]);
  while (backwardQueue.length > 0) {
    const current = backwardQueue.shift();
    if (current === undefined) {
      break;
    }
    for (const edge of edges) {
      if (edge.to === current) {
        edgeIds.add(edge.id);
        nodeIds.add(edge.from);
        if (!seenBackward.has(edge.from)) {
          seenBackward.add(edge.from);
          backwardQueue.push(edge.from);
        }
      }
    }
  }

  return { nodeIds, edgeIds };
};
