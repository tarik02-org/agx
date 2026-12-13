/**
 * Fullscreen interactive Explain Flow modal powered by React Flow (@xyflow/react):
 * pan/zoom/minimap canvas, composable multi-context presets, expandable bulk resource groups,
 * transitive path highlighting, and a right-hand inspector with single-resource micro-traces.
 */
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import { Link } from "@tanstack/react-router";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import type { Edge, Node, NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import * as Match from "effect/Match";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Globe,
  Layers,
  Loader2,
  MapPin,
  Maximize2,
  MessageSquare,
  Minimize2,
  Package,
  PanelRight,
  Pencil,
  Plug,
  Plus,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Tag,
  X,
} from "lucide-react";
import { useTheme } from "next-themes";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ComboboxControl } from "#/components/choice.tsx";
import type { Choice } from "#/components/choice.tsx";
import { ActionBadge, ConditionChips, kindLabels, outcomeVariant, policyText } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import type { ContextSearch } from "#/components/context-picker.tsx";
import { buildExplainFlow, connectedSubgraph } from "#/components/explain-flow-graph.ts";
import type {
  ExplainFlowGraph,
  FlowColumn,
  FlowEdgeKind,
  FlowNode,
  LayoutPosition,
  ResourceEntryRef,
} from "#/components/explain-flow-graph.ts";
import { ResourceName, resourceLabel } from "#/components/skill-name.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Dialog, DialogContent, DialogTitle } from "#/components/ui/dialog.tsx";
import { cn } from "cn";

type FocusState =
  | { readonly kind: "none" }
  | { readonly kind: "node"; readonly nodeId: string }
  | { readonly kind: "resource"; readonly resourceId: string; readonly fromNodeId?: string | undefined };

interface FlowCardActions {
  readonly onHover: (nodeId: string | null) => void;
  readonly onSelect: (node: FlowNode) => void;
  readonly onToggleExpand: (node: FlowNode) => void;
}

const FlowCardActionsContext = createContext<FlowCardActions>({
  onHover: () => undefined,
  onSelect: () => undefined,
  onToggleExpand: () => undefined,
});

interface FlowCardNodeData extends Record<string, unknown> {
  readonly node: FlowNode;
  readonly pinned: boolean;
  readonly highlighted: boolean;
  readonly hasRightHandle: boolean;
  readonly focusedResourceId: string | null;
}

interface ColumnHeaderNodeData extends Record<string, unknown> {
  readonly title: string;
  readonly count: number;
  readonly width: number;
}

type FlowCardRFNode = Node<FlowCardNodeData, "flowCard">;
type ColumnHeaderRFNode = Node<ColumnHeaderNodeData, "columnHeader">;
type CanvasRFNode = FlowCardRFNode | ColumnHeaderRFNode;

const kindOrder: ReadonlyArray<Resource.ResourceKind> = ["mcp_server", "skill", "instructions", "prompt"];

const kindHeadings: Readonly<Record<Resource.ResourceKind, string>> = {
  mcp_server: "MCP servers",
  skill: "Skills",
  instructions: "Instructions",
  prompt: "Prompts",
};

const columnTitles: Readonly<Record<FlowColumn, string>> = {
  context: "1 · Contexts",
  rule: "2 · Rules",
  via: "3 · Bundles & Labels",
  resource: "4 · Resources",
};

const labelBgPadding: [number, number] = [4, 2];

const edgeColor = (kind: FlowEdgeKind, focused: boolean): string =>
  Match.value(kind).pipe(
    Match.when("tighten", () => (focused ? "#f59e0b" : "rgba(245, 158, 11, 0.55)")),
    Match.when("remove", () => (focused ? "#ef4444" : "rgba(239, 68, 68, 0.55)")),
    Match.when("request", () => (focused ? "#0ea5e9" : "rgba(14, 165, 233, 0.55)")),
    Match.when("add", () => (focused ? "var(--primary)" : "var(--border)")),
    Match.exhaustive,
  );

function NodeIcon({ node }: { readonly node: FlowNode }) {
  const iconClass = cn(
    "size-3.5 shrink-0",
    Match.value(node.tone).pipe(
      Match.when("policy", () => "text-amber-500"),
      Match.when("remove", () => "text-destructive"),
      Match.when("request", () => "text-sky-500"),
      Match.orElse(() => "text-muted-foreground"),
    ),
  );
  if (node.column === "context") {
    return node.id === "ctx:global" ? <Globe className={iconClass} /> : <MapPin className={iconClass} />;
  }
  if (node.column === "rule") {
    return node.tone === "policy" ? <ShieldAlert className={iconClass} /> : <SlidersHorizontal className={iconClass} />;
  }
  if (node.column === "via") {
    if (node.entity.kind === "bundle") {
      return <Package className={iconClass} />;
    }
    if (node.entity.kind === "label") {
      return <Tag className={iconClass} />;
    }
    return <Layers className={iconClass} />;
  }
  if (node.tone === "policy") {
    return <ShieldAlert className={iconClass} />;
  }
  if (node.entity.kind === "resource") {
    return Match.value(node.entity.resourceKind).pipe(
      Match.when("mcp_server", () => <Plug className={iconClass} />),
      Match.when("instructions", () => <FileText className={iconClass} />),
      Match.when("prompt", () => <MessageSquare className={iconClass} />),
      Match.when("skill", () => <Sparkles className={iconClass} />),
      Match.exhaustive,
    );
  }
  return <Sparkles className={iconClass} />;
}

function ColumnHeaderNode({ data }: NodeProps<ColumnHeaderRFNode>) {
  return (
    <div
      style={{ width: data.width }}
      className="pointer-events-none flex items-center justify-between border-b border-border/60 pb-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase"
    >
      <span>{data.title}</span>
      <span className="font-mono">{data.count}</span>
    </div>
  );
}

function FlowCardNode({ data }: NodeProps<FlowCardRFNode>) {
  const { node, pinned, highlighted, hasRightHandle, focusedResourceId } = data;
  const { onHover, onSelect, onToggleExpand } = useContext(FlowCardActionsContext);
  const hasLeftHandle = node.column !== "context";

  const surfaceClass = pinned
    ? "border-primary bg-accent/70 ring-2 ring-primary/30"
    : node.tone === "policy"
      ? "border-amber-500/45 bg-amber-500/8 hover:border-amber-500/80"
      : node.tone === "remove"
        ? "border-destructive/45 bg-destructive/8 hover:border-destructive/80"
        : node.tone === "request"
          ? "border-sky-500/45 bg-sky-500/8 hover:border-sky-500/80"
          : node.tone === "skipped"
            ? "border-dashed border-border/70 bg-muted/30 text-muted-foreground hover:border-border"
            : "border-border bg-card hover:border-primary/60 hover:bg-accent/35";

  // Resource card fanned out in a 2D grid from an expanded bundle/label/rule.
  if (node.entity.kind === "resource" && node.fromGroupId !== undefined) {
    return (
      <div
        title={node.title}
        style={{ width: node.width }}
        onMouseEnter={() => onHover(node.id)}
        onMouseLeave={() => onHover(null)}
        onClick={(event) => {
          event.stopPropagation();
          onSelect(node);
        }}
        className={cn(
          "nodrag nopan relative flex h-[82px] cursor-pointer flex-col gap-1 overflow-hidden rounded-lg border px-2.5 py-2 text-left text-xs text-foreground shadow-xs transition-[opacity,background-color,border-color,box-shadow] duration-200 ease-out",
          surfaceClass,
          !highlighted && "opacity-35",
        )}
      >
        <Handle
          type="target"
          position={Position.Left}
          className="!size-1.5 !border-background !bg-muted-foreground/60"
        />
        <div className="flex h-4 shrink-0 items-center justify-between gap-1.5">
          <span className="flex min-w-0 items-center gap-1.5 font-medium">
            <NodeIcon node={node} />
            <span className="truncate">{node.title}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {node.connections !== undefined && node.connections.length > 0 ? (
              <Badge variant="outline" className="h-4 px-1 font-mono text-[10px] font-normal">
                @{node.connections[0]}
              </Badge>
            ) : null}
            {node.badge === undefined ? null : (
              <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-normal">
                {node.badge}
              </Badge>
            )}
          </span>
        </div>
        {node.preview !== undefined ? (
          <p
            className={cn(
              "min-w-0 text-muted-foreground",
              node.previewMono === true
                ? "truncate font-mono text-[10px] leading-[14px]"
                : "line-clamp-3 whitespace-pre-line text-[11px] leading-[14px]",
            )}
          >
            {node.preview}
          </p>
        ) : (
          <span className="truncate font-mono text-[10px] leading-[14px] text-muted-foreground/70">
            {node.entity.id}
          </span>
        )}
      </div>
    );
  }

  // Individual top-level resource card (MCP servers, tightened, excluded, small groups).
  if (node.entity.kind === "resource") {
    const inlineConnections = (node.connections?.length ?? 0) <= 1 ? node.connections : undefined;
    const extraConnections = (node.connections?.length ?? 0) > 1 ? node.connections : undefined;
    return (
      <div
        title={node.title}
        style={{ width: node.width }}
        onMouseEnter={() => onHover(node.id)}
        onMouseLeave={() => onHover(null)}
        onClick={(event) => {
          event.stopPropagation();
          onSelect(node);
        }}
        className={cn(
          "nodrag nopan relative flex cursor-pointer flex-col gap-1 rounded-lg border px-2.5 py-2 text-left text-xs shadow-xs transition-[opacity,background-color,border-color,box-shadow] duration-200 ease-out",
          surfaceClass,
          !highlighted && "opacity-35",
        )}
      >
        <Handle type="target" position={Position.Left} className="!size-2 !border-background !bg-muted-foreground/60" />

        <div className="flex items-center justify-between gap-1.5">
          <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <NodeIcon node={node} />
            <span className="truncate">{node.title}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {inlineConnections?.map((conn) => (
              <Badge key={conn} variant="outline" className="h-4 px-1 font-mono text-[10px] font-normal">
                @{conn}
              </Badge>
            ))}
            {node.badge === undefined ? null : (
              <Badge
                variant={node.tone === "policy" ? "outline" : "secondary"}
                className={cn(
                  "h-4 px-1.5 text-[10px] font-normal",
                  node.tone === "policy" && "border-amber-500/45 text-amber-600 dark:text-amber-400",
                  node.tone === "remove" && "border-destructive/45 text-destructive",
                )}
              >
                {node.badge}
              </Badge>
            )}
          </span>
        </div>

        {node.subtitle !== undefined || extraConnections !== undefined ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            {extraConnections?.map((conn) => (
              <Badge key={conn} variant="outline" className="h-4 px-1 font-mono text-[10px] font-normal">
                @{conn}
              </Badge>
            ))}
            {node.subtitle === undefined ? null : (
              <span className={cn("truncate", node.tone === "policy" && "text-amber-600 dark:text-amber-400")}>
                {node.subtitle}
              </span>
            )}
          </div>
        ) : null}

        {node.preview !== undefined ? (
          <p
            className={cn(
              "min-w-0 text-muted-foreground",
              node.previewMono === true
                ? "truncate font-mono text-[10px] leading-[14px]"
                : "line-clamp-2 whitespace-pre-line text-[11px] leading-[14.5px]",
            )}
          >
            {node.preview}
          </p>
        ) : null}
      </div>
    );
  }

  const tracedCollapsedItem =
    node.expandable === true && node.expanded !== true && focusedResourceId !== null
      ? node.items?.find((item) => item.id === focusedResourceId)
      : undefined;

  return (
    <div
      style={{ width: node.width }}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
      onClick={(event) => {
        event.stopPropagation();
        onSelect(node);
      }}
      className={cn(
        "nodrag nopan relative flex cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2 text-left text-xs shadow-xs transition-[opacity,background-color,border-color,box-shadow] duration-200 ease-out",
        surfaceClass,
        !highlighted && "opacity-35",
      )}
    >
      {hasLeftHandle ? (
        <Handle type="target" position={Position.Left} className="!size-2 !border-background !bg-muted-foreground/60" />
      ) : null}
      {node.column !== "resource" ? (
        <Handle
          type="source"
          position={Position.Right}
          className={cn(
            "!size-2 !border-background !bg-muted-foreground/60 transition-opacity",
            !hasRightHandle && "pointer-events-none opacity-0",
          )}
        />
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
          <NodeIcon node={node} />
          <span className={cn("truncate", node.entity.kind === "label" && "font-mono text-xs")}>{node.title}</span>
        </span>
        {node.count > 0 ? (
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{node.count}</span>
        ) : null}
      </div>

      {node.badge !== undefined || node.subtitle !== undefined || (node.connections?.length ?? 0) > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
          {node.badge === undefined ? null : (
            <Badge
              variant={node.tone === "policy" || node.tone === "skipped" ? "outline" : "secondary"}
              className={cn(
                "h-4 px-1.5 text-[10px] font-normal",
                node.tone === "policy" && "border-amber-500/45 text-amber-600 dark:text-amber-400",
                node.tone === "remove" && "border-destructive/45 text-destructive",
              )}
            >
              {node.badge}
            </Badge>
          )}
          {node.connections?.map((conn) => (
            <Badge key={conn} variant="outline" className="h-4 px-1.5 font-mono text-[10px] font-normal">
              @{conn}
            </Badge>
          ))}
          {node.subtitle === undefined ? null : <span className="truncate">{node.subtitle}</span>}
        </div>
      ) : null}

      {node.matched === undefined ? null : (
        <div className="min-w-0 pt-0.5">
          <ConditionChips when={node.matched} emptyLabel={null} className="max-w-full" />
        </div>
      )}

      {tracedCollapsedItem !== undefined ? (
        <div className="truncate rounded border border-primary/50 bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-foreground">
          Tracing: {tracedCollapsedItem.title}
        </div>
      ) : null}

      {node.expandable === true ? (
        <div className="pt-0.5">
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onToggleExpand(node);
            }}
            className="nodrag nopan inline-flex cursor-pointer items-center gap-1 rounded border border-border/80 bg-background/80 px-1.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary hover:bg-accent"
          >
            {node.expanded === true ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            {node.expanded === true ? "Collapse" : `Expand ${node.expandableCount ?? node.count} items`}
          </button>
        </div>
      ) : null}
    </div>
  );
}

const nodeTypes = {
  flowCard: FlowCardNode,
  columnHeader: ColumnHeaderNode,
};

/** Splits contexts into location contexts (path/gitRemote) vs signal-only contexts for composable multi-context switching. */
const partitionContexts = (contexts: ReadonlyArray<NamedContext.NamedContext>) => {
  const places: Array<{
    readonly ctx: NamedContext.NamedContext;
    readonly path?: string | undefined;
    readonly remote?: string | undefined;
  }> = [];
  const signalContexts: Array<{
    readonly ctx: NamedContext.NamedContext;
    readonly signals: ReadonlyArray<string>;
  }> = [];
  for (const ctx of contexts) {
    const clause = ctx.clauses[0];
    const rawPath = clause?.path?.[0];
    const rawRemote = clause?.gitRemote?.[0];
    if (rawPath !== undefined || rawRemote !== undefined) {
      places.push({
        ctx,
        path: rawPath === undefined ? undefined : rawPath.replace(/\/\*+$/, ""),
        remote: rawRemote === undefined ? undefined : rawRemote.replace(/\*+$/, "example"),
      });
    } else if (clause?.signals !== undefined && clause.signals.length > 0) {
      signalContexts.push({ ctx, signals: clause.signals });
    }
  }
  return { places, signalContexts };
};

export function ExplainFlowModal({
  open,
  onOpenChange,
  selection,
  fetching = false,
  rules,
  contexts,
  context,
  onApplyContext,
  names,
  onEditRule,
  onEditContext,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly selection: Selection.Selection;
  readonly fetching?: boolean | undefined;
  readonly rules: ReadonlyArray<Rule.Rule>;
  readonly contexts: ReadonlyArray<NamedContext.NamedContext>;
  readonly context: ContextSearch;
  readonly onApplyContext: (next: ContextSearch) => void;
  readonly names: Names;
  readonly onEditRule?: ((ruleId: string) => void) | undefined;
  readonly onEditContext?: ((contextId: string) => void) | undefined;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[calc(100svh-1rem)] max-h-[calc(100svh-1rem)] w-[calc(100vw-1rem)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
      >
        <ReactFlowProvider>
          <ExplainFlowWorkspace
            selection={selection}
            fetching={fetching}
            rules={rules}
            contexts={contexts}
            context={context}
            onApplyContext={onApplyContext}
            names={names}
            onClose={() => onOpenChange(false)}
            onEditRule={onEditRule}
            onEditContext={onEditContext}
          />
        </ReactFlowProvider>
      </DialogContent>
    </Dialog>
  );
}

const REFLOW_DURATION_MS = 240;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 1.75;

const isDiscreteMouseWheel = (event: WheelEvent): boolean => {
  if (event.ctrlKey || event.metaKey || event.deltaX !== 0 || event.deltaY === 0) {
    return false;
  }
  if (event.deltaMode === 1) {
    return true;
  }
  const absY = Math.abs(event.deltaY);
  return Number.isInteger(absY) && absY >= 50 && (absY % 100 === 0 || absY % 120 === 0);
};

interface BuildRFNodesInput {
  readonly graph: ExplainFlowGraph;
  readonly positions: ReadonlyMap<string, LayoutPosition>;
  readonly outgoingNodeIds: ReadonlySet<string>;
  readonly activeFocus: FocusState;
  readonly activeHighlight: { readonly nodeIds: ReadonlySet<string> } | null;
  readonly focusedResourceId: string | null;
  readonly prevById?: ReadonlyMap<string, CanvasRFNode> | undefined;
}

const buildRFNodes = ({
  graph,
  positions,
  outgoingNodeIds,
  activeFocus,
  activeHighlight,
  focusedResourceId,
  prevById,
}: BuildRFNodesInput): Array<CanvasRFNode> => {
  const columns: ReadonlyArray<FlowColumn> =
    graph.columnCounts.via > 0 ? ["context", "rule", "via", "resource"] : ["context", "rule", "resource"];

  const headers: Array<ColumnHeaderRFNode> = columns.map((col) => {
    const id = `col-header:${col}`;
    const existing = prevById?.get(id);
    const measuredProps = existing?.measured === undefined ? {} : { measured: existing.measured };
    return {
      id,
      type: "columnHeader",
      position: { x: graph.columnXs[col], y: -44 },
      initialWidth: graph.columnWidths[col],
      initialHeight: 24,
      ...measuredProps,
      draggable: false,
      selectable: false,
      focusable: false,
      style: { pointerEvents: "none" },
      data: {
        title: graph.columnCounts.via === 0 && col === "resource" ? "3 · Resources" : columnTitles[col],
        count: graph.columnCounts[col],
        width: graph.columnWidths[col],
      },
    };
  });

  const cards: Array<FlowCardRFNode> = graph.nodes.map((node) => {
    const existing = prevById?.get(node.id);
    const measuredProps = existing?.measured === undefined ? {} : { measured: existing.measured };
    const pos = positions.get(node.id) ?? graph.positions.get(node.id) ?? { x: 0, y: 0 };
    const highlighted = activeHighlight === null || activeHighlight.nodeIds.has(node.id);
    const pinned =
      (activeFocus.kind === "node" && activeFocus.nodeId === node.id) ||
      (activeFocus.kind === "resource" && node.entity.kind === "resource" && node.entity.id === activeFocus.resourceId);
    return {
      id: node.id,
      type: "flowCard",
      position: pos,
      initialWidth: node.width,
      initialHeight: node.height,
      ...measuredProps,
      draggable: false,
      style: { pointerEvents: "all" },
      data: {
        node,
        pinned,
        highlighted,
        hasRightHandle: outgoingNodeIds.has(node.id),
        focusedResourceId,
      },
    };
  });

  return [...headers, ...cards];
};

function ExplainFlowWorkspace({
  selection,
  fetching,
  rules,
  contexts,
  context,
  onApplyContext,
  names,
  onClose,
  onEditRule,
  onEditContext,
}: {
  readonly selection: Selection.Selection;
  readonly fetching: boolean;
  readonly rules: ReadonlyArray<Rule.Rule>;
  readonly contexts: ReadonlyArray<NamedContext.NamedContext>;
  readonly context: ContextSearch;
  readonly onApplyContext: (next: ContextSearch) => void;
  readonly names: Names;
  readonly onClose: () => void;
  readonly onEditRule?: ((ruleId: string) => void) | undefined;
  readonly onEditContext?: ((contextId: string) => void) | undefined;
}) {
  const { resolvedTheme } = useTheme();
  const reactFlow = useReactFlow<CanvasRFNode, Edge>();
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [showSkipped, setShowSkipped] = useState(false);
  const [showSummary, setShowSummary] = useState(false);
  const [focus, setFocus] = useState<FocusState>({ kind: "none" });
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  // Two-finger trackpad gestures pan and pinch zooms natively, while discrete mouse-wheel notches
  // (e.g. +/-100 or +/-120px vertical ticks outside trackpad momentum) smoothly ease zoom around the cursor.
  useEffect(() => {
    const el = canvasRef.current;
    if (el === null) {
      return;
    }
    let lastTrackpadAt = 0;
    let zoomRaf = 0;
    let targetZoom: number | null = null;
    let anchorX = 0;
    let anchorY = 0;

    const cancelZoom = () => {
      if (zoomRaf !== 0) {
        cancelAnimationFrame(zoomRaf);
        zoomRaf = 0;
      }
      targetZoom = null;
    };

    const stepZoom = () => {
      if (targetZoom === null) {
        zoomRaf = 0;
        return;
      }
      const vp = reactFlow.getViewport();
      const diff = targetZoom - vp.zoom;
      const done = Math.abs(diff) < 0.0015;
      const nextZoom = done ? targetZoom : vp.zoom + diff * 0.28;
      const scale = nextZoom / vp.zoom;
      void reactFlow.setViewport({
        x: anchorX - (anchorX - vp.x) * scale,
        y: anchorY - (anchorY - vp.y) * scale,
        zoom: nextZoom,
      });
      if (done) {
        zoomRaf = 0;
        targetZoom = null;
      } else {
        zoomRaf = requestAnimationFrame(stepZoom);
      }
    };

    const onWheel = (event: WheelEvent) => {
      const now = performance.now();
      if (isDiscreteMouseWheel(event) && now - lastTrackpadAt > 250) {
        event.preventDefault();
        event.stopPropagation();
        const rect = el.getBoundingClientRect();
        anchorX = event.clientX - rect.left;
        anchorY = event.clientY - rect.top;
        const baseZoom = targetZoom ?? reactFlow.getViewport().zoom;
        const factor = 2 ** (-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.002));
        targetZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, baseZoom * factor));
        if (zoomRaf === 0) {
          zoomRaf = requestAnimationFrame(stepZoom);
        }
        return;
      }
      cancelZoom();
      if (!event.ctrlKey && !event.metaKey) {
        lastTrackpadAt = now;
      }
    };

    const onPointerDown = () => cancelZoom();

    el.addEventListener("wheel", onWheel, { capture: true, passive: false });
    el.addEventListener("pointerdown", onPointerDown, { capture: true });
    return () => {
      cancelZoom();
      el.removeEventListener("wheel", onWheel, { capture: true });
      el.removeEventListener("pointerdown", onPointerDown, { capture: true });
    };
  }, [reactFlow]);

  const graph = useMemo(
    () => buildExplainFlow(selection, rules, names, { expandedGroups, showSkipped }),
    [selection, rules, names, expandedGroups, showSkipped],
  );

  const activeFocus: FocusState = useMemo(
    () =>
      focus.kind === "node" && !graph.nodesById.has(focus.nodeId)
        ? { kind: "none" }
        : focus.kind === "resource" && !graph.entriesById.has(focus.resourceId)
          ? { kind: "none" }
          : focus,
    [focus, graph.nodesById, graph.entriesById],
  );

  const activeHoveredNodeId = hoveredNodeId !== null && graph.nodesById.has(hoveredNodeId) ? hoveredNodeId : null;

  const activeHighlight = useMemo(() => {
    if (activeHoveredNodeId !== null) {
      return connectedSubgraph(activeHoveredNodeId, graph.edges);
    }
    if (activeFocus.kind === "node") {
      return connectedSubgraph(activeFocus.nodeId, graph.edges);
    }
    if (activeFocus.kind === "resource") {
      return graph.traceByResourceId.get(activeFocus.resourceId) ?? null;
    }
    return null;
  }, [activeHoveredNodeId, activeFocus, graph]);

  const hoverTimerRef = useRef<number | null>(null);
  const hoveredRef = useRef<string | null>(null);

  const clearHoverNow = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    hoveredRef.current = null;
    setHoveredNodeId(null);
  }, []);

  const handleHover = useCallback((nextId: string | null) => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (nextId === hoveredRef.current) {
      return;
    }
    const delay = nextId === null ? 90 : hoveredRef.current === null ? 55 : 25;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      hoveredRef.current = nextId;
      setHoveredNodeId(nextId);
    }, delay);
  }, []);

  useEffect(
    () => () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
    },
    [],
  );

  const applyContext = useCallback(
    (next: ContextSearch) => {
      clearHoverNow();
      setFocus({ kind: "none" });
      onApplyContext(next);
    },
    [onApplyContext, clearHoverNow],
  );

  const toggleGroupKey = useCallback(
    (groupKey: string) => {
      clearHoverNow();
      setExpandedGroups((prev) => {
        const next = new Set(prev);
        if (next.has(groupKey)) {
          next.delete(groupKey);
        } else {
          next.add(groupKey);
        }
        return next;
      });
    },
    [clearHoverNow],
  );

  const handleToggleExpand = useCallback(
    (node: FlowNode) => {
      if (node.expandable === true) {
        toggleGroupKey(node.id);
      }
    },
    [toggleGroupKey],
  );

  const handleSelectNode = useCallback(
    (node: FlowNode) => {
      clearHoverNow();
      if (node.entity.kind === "resource") {
        const resourceId = node.entity.id;
        setFocus((current) =>
          current.kind === "resource" && current.resourceId === resourceId
            ? { kind: "none" }
            : { kind: "resource", resourceId, fromNodeId: node.fromGroupId },
        );
        return;
      }
      setFocus((current) =>
        current.kind === "node" && current.nodeId === node.id ? { kind: "none" } : { kind: "node", nodeId: node.id },
      );
    },
    [clearHoverNow],
  );

  const focusedResourceId = activeFocus.kind === "resource" ? activeFocus.resourceId : null;
  const outgoingNodeIds = useMemo(() => new Set(graph.edges.map((edge) => edge.from)), [graph.edges]);

  const cardActions = useMemo<FlowCardActions>(
    () => ({
      onHover: handleHover,
      onSelect: handleSelectNode,
      onToggleExpand: handleToggleExpand,
    }),
    [handleHover, handleSelectNode, handleToggleExpand],
  );

  const [initialNodes] = useState<Array<CanvasRFNode>>(() =>
    buildRFNodes({
      graph,
      positions: graph.positions,
      outgoingNodeIds,
      activeFocus,
      activeHighlight,
      focusedResourceId,
    }),
  );

  const latestUiRef = useRef({
    outgoingNodeIds,
    activeFocus,
    activeHighlight,
    focusedResourceId,
  });
  useEffect(() => {
    latestUiRef.current = { outgoingNodeIds, activeFocus, activeHighlight, focusedResourceId };
  }, [outgoingNodeIds, activeFocus, activeHighlight, focusedResourceId]);

  // Sync graph structure & smoothly animate both expand and collapse inside React Flow's store while preserving
  // `measured` dimensions and handle bounds so edges and column headers stay continuously visible during reflows.
  const mountedRef = useRef(false);
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }

    const prevNodes = reactFlow.getNodes();
    const prevById = new Map<string, CanvasRFNode>(
      prevNodes.filter((n) => n.type !== "flowCard" || n.style?.pointerEvents !== "none").map((n) => [n.id, n]),
    );
    const target = graph.positions;

    const start = new Map<string, LayoutPosition>();
    const animTarget = new Map<string, LayoutPosition>(target);
    const enteringIds = new Set<string>();
    const exitingNodes: Array<FlowCardRFNode> = [];
    const exitingIds = new Set<string>();
    let needsAnimation = false;

    for (const [id, tPos] of target) {
      const existing = prevById.get(id);
      if (existing !== undefined) {
        start.set(id, existing.position);
        if (Math.abs(existing.position.x - tPos.x) > 0.5 || Math.abs(existing.position.y - tPos.y) > 0.5) {
          needsAnimation = true;
        }
        continue;
      }
      const flowNode = graph.nodesById.get(id);
      const parentExisting = flowNode?.fromGroupId === undefined ? undefined : prevById.get(flowNode.fromGroupId);
      if (parentExisting !== undefined) {
        start.set(id, { x: parentExisting.position.x + 80, y: parentExisting.position.y + 16 });
        enteringIds.add(id);
        needsAnimation = true;
      } else {
        start.set(id, tPos);
      }
    }

    // Keep collapsed grid child cards briefly during the animation so they fold smoothly back into their parent.
    for (const prev of prevById.values()) {
      if (prev.type !== "flowCard" || graph.nodesById.has(prev.id)) {
        continue;
      }
      const parentGroupId = prev.data.node.fromGroupId;
      const parentTarget = parentGroupId === undefined ? undefined : target.get(parentGroupId);
      if (parentTarget !== undefined) {
        start.set(prev.id, prev.position);
        animTarget.set(prev.id, { x: parentTarget.x + 80, y: parentTarget.y + 16 });
        exitingIds.add(prev.id);
        exitingNodes.push({
          ...prev,
          style: { ...prev.style, pointerEvents: "none", opacity: 1 },
        });
        needsAnimation = true;
      }
    }

    const ui = latestUiRef.current;
    reactFlow.setNodes((prev) => {
      const nextNodes = buildRFNodes({
        graph,
        positions: needsAnimation ? start : target,
        outgoingNodeIds: ui.outgoingNodeIds,
        activeFocus: ui.activeFocus,
        activeHighlight: ui.activeHighlight,
        focusedResourceId: ui.focusedResourceId,
        prevById: new Map(prev.map((n) => [n.id, n])),
      }).map((n) => (enteringIds.has(n.id) ? { ...n, style: { ...n.style, opacity: 0 } } : n));
      return exitingNodes.length > 0 ? [...nextNodes, ...exitingNodes] : nextNodes;
    });

    if (!needsAnimation) {
      return;
    }

    let rafId = 0;
    const startTime = performance.now();

    const tick = (now: number) => {
      const progress = Math.min(1, (now - startTime) / REFLOW_DURATION_MS);
      const eased = progress >= 1 ? 1 : 1 - (1 - progress) ** 3;
      reactFlow.setNodes((prev) => {
        const list = progress >= 1 && exitingIds.size > 0 ? prev.filter((n) => !exitingIds.has(n.id)) : prev;
        return list.map((n) => {
          const sPos = start.get(n.id);
          const tPos = animTarget.get(n.id);
          const isEntering = enteringIds.has(n.id);
          const isExiting = exitingIds.has(n.id);
          const hasDelta =
            sPos !== undefined &&
            tPos !== undefined &&
            (Math.abs(sPos.x - tPos.x) > 0.5 || Math.abs(sPos.y - tPos.y) > 0.5);
          if (!hasDelta && !isEntering && !isExiting) {
            return n;
          }
          const position = hasDelta
            ? {
                x: sPos.x + (tPos.x - sPos.x) * eased,
                y: sPos.y + (tPos.y - sPos.y) * eased,
              }
            : n.position;
          if (isEntering) {
            const style =
              progress >= 1 ? { pointerEvents: "all" as const } : { ...n.style, opacity: Math.min(1, eased * 1.15) };
            return { ...n, position, style };
          }
          if (isExiting) {
            return { ...n, position, style: { ...n.style, opacity: Math.max(0, 1 - eased * 1.25) } };
          }
          return { ...n, position };
        });
      });
      if (progress < 1) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [graph, reactFlow]);

  // Sync highlight/focus/handle state independently so hover & click never interrupt an in-flight position glide.
  useEffect(() => {
    reactFlow.setNodes((prev) =>
      prev.map((n) => {
        if (n.type !== "flowCard" || n.style?.pointerEvents === "none") {
          return n;
        }
        const flowNode = n.data.node;
        const highlighted = activeHighlight === null || activeHighlight.nodeIds.has(flowNode.id);
        const pinned =
          (activeFocus.kind === "node" && activeFocus.nodeId === flowNode.id) ||
          (activeFocus.kind === "resource" &&
            flowNode.entity.kind === "resource" &&
            flowNode.entity.id === activeFocus.resourceId);
        const hasRightHandle = outgoingNodeIds.has(flowNode.id);
        if (
          n.data.highlighted === highlighted &&
          n.data.pinned === pinned &&
          n.data.focusedResourceId === focusedResourceId &&
          n.data.hasRightHandle === hasRightHandle
        ) {
          return n;
        }
        return {
          ...n,
          data: {
            ...n.data,
            pinned,
            highlighted,
            hasRightHandle,
            focusedResourceId,
          },
        };
      }),
    );
  }, [reactFlow, activeFocus, activeHighlight, focusedResourceId, outgoingNodeIds]);

  const rfEdges: Array<Edge> = useMemo(
    () =>
      graph.edges.map((edge) => {
        const focused = activeHighlight !== null && activeHighlight.edgeIds.has(edge.id);
        const visible = activeHighlight === null || focused;
        const isGroupFanout = graph.nodesById.get(edge.to)?.fromGroupId !== undefined;
        const stroke = edgeColor(edge.kind, focused);
        return {
          id: edge.id,
          source: edge.from,
          target: edge.to,
          type: "default",
          animated: edge.kind === "tighten" && visible,
          label: focused ? edge.label : undefined,
          labelStyle: { fontSize: 10, fill: "#f59e0b", fontWeight: 500 },
          labelBgStyle: { fill: "var(--popover)", fillOpacity: 0.9 },
          labelBgPadding,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: isGroupFanout && !focused ? 10 : 14,
            height: isGroupFanout && !focused ? 10 : 14,
            color: stroke,
          },
          style: {
            stroke,
            strokeWidth: focused ? 2.25 : isGroupFanout ? 1.1 : 1.4,
            strokeDasharray: edge.kind === "tighten" || edge.kind === "request" ? "5 3" : undefined,
            opacity: !visible ? 0.18 : isGroupFanout && !focused ? 0.42 : 1,
            transition: "stroke 200ms ease-out, stroke-width 200ms ease-out, opacity 200ms ease-out",
          },
        };
      }),
    [graph.edges, graph.nodesById, activeHighlight],
  );

  const resourceChoices: ReadonlyArray<Choice> = useMemo(() => {
    const allEntries = [...graph.entriesById.values()];
    return kindOrder.flatMap((kind) =>
      allEntries
        .filter(({ entry }) => Resource.kindOf(entry.resource.spec) === kind)
        .toSorted((a, b) => a.entry.resource.name.localeCompare(b.entry.resource.name))
        .map(({ entry, bucket }) => {
          const suffix =
            bucket === "excluded"
              ? " · excluded"
              : bucket === "requestable"
                ? " · on request"
                : entry.tightenings.length > 0
                  ? " · policy tightened"
                  : "";
          return {
            value: entry.resource.id,
            label: resourceLabel(entry.resource),
            detail: `${entry.resource.id}${suffix}`,
            group: kindHeadings[kind],
          };
        }),
    );
  }, [graph.entriesById]);

  const { places, signalContexts } = useMemo(() => partitionContexts(contexts), [contexts]);
  const activeSignals = context.signals ?? [];

  const toggleSignalGroup = (signals: ReadonlyArray<string>) => {
    const allOn = signals.every((s) => activeSignals.includes(s));
    const next = allOn
      ? activeSignals.filter((s) => !signals.includes(s))
      : [...new Set([...activeSignals, ...signals])];
    applyContext({ ...context, signals: next.length === 0 ? undefined : next });
  };

  const allExpanded =
    graph.collapsibleGroupKeys.length > 0 && graph.collapsibleGroupKeys.every((key) => expandedGroups.has(key));

  const inspectorOpen = activeFocus.kind !== "none" || showSummary;
  const tightenedCount = selection.selected.filter((entry) => entry.tightenings.length > 0).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Slim single-row top toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
          <DialogTitle className="shrink-0 text-xs font-semibold tracking-tight">Flow</DialogTitle>
          <div
            role="group"
            aria-label="Location context"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border bg-muted/50 p-0.5"
          >
            <button
              type="button"
              onClick={() => applyContext({ ...context, path: undefined, remote: undefined })}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs transition-colors",
                context.path === undefined && context.remote === undefined
                  ? "bg-primary font-medium text-primary-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Globe className="size-3" />
              Global
            </button>
            {places.map((place) => {
              const active = place.path === context.path && place.remote === context.remote;
              return (
                <button
                  key={place.ctx.id}
                  type="button"
                  onClick={() => applyContext({ ...context, path: place.path, remote: place.remote })}
                  className={cn(
                    "inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs transition-colors",
                    active
                      ? "bg-primary font-medium text-primary-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <MapPin className="size-3" />
                  {place.ctx.name}
                </button>
              );
            })}
          </div>
          {signalContexts.map((sc) => {
            const active = sc.signals.every((s) => activeSignals.includes(s));
            return (
              <button
                key={sc.ctx.id}
                type="button"
                onClick={() => toggleSignalGroup(sc.signals)}
                title={`Toggle signal context (${sc.signals.join(", ")})`}
                className={cn(
                  "inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-xs transition-colors",
                  active
                    ? "border-primary bg-primary/15 font-medium text-primary"
                    : "border-dashed border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground",
                )}
              >
                {active ? <Check className="size-3" /> : <Plus className="size-3" />}
                {sc.ctx.name}
              </button>
            );
          })}
          <Loader2
            aria-hidden={!fetching}
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-opacity",
              fetching ? "animate-spin opacity-100" : "opacity-0",
            )}
          />
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <div className="w-44 sm:w-52">
            <ComboboxControl
              aria-label="Trace a resource"
              placeholder="Trace resource…"
              searchPlaceholder="Search resolved resources…"
              size="sm"
              value={activeFocus.kind === "resource" ? activeFocus.resourceId : ""}
              options={resourceChoices}
              onValueChange={(value) => {
                clearHoverNow();
                setFocus(value === "" ? { kind: "none" } : { kind: "resource", resourceId: value });
              }}
            />
          </div>
          {graph.collapsibleGroupKeys.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              title={allExpanded ? "Collapse expanded groups" : "Expand all groups"}
              onClick={() => {
                clearHoverNow();
                setExpandedGroups(allExpanded ? new Set() : new Set(graph.collapsibleGroupKeys));
              }}
            >
              {allExpanded ? <Minimize2 className="size-3" /> : <Maximize2 className="size-3" />}
              <span className="hidden md:inline">{allExpanded ? "Collapse all" : "Expand all"}</span>
            </Button>
          ) : null}
          {graph.skippedCount > 0 ? (
            <Button
              type="button"
              size="xs"
              variant={showSkipped ? "secondary" : "outline"}
              title="Toggle unmatched and disabled rules"
              onClick={() => setShowSkipped((prev) => !prev)}
            >
              {showSkipped ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
              <span className="hidden md:inline">Unmatched ({graph.skippedCount})</span>
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant={inspectorOpen ? "secondary" : "ghost"}
            title={inspectorOpen ? "Hide inspector" : "Show summary inspector"}
            aria-label={inspectorOpen ? "Hide inspector" : "Show summary inspector"}
            onClick={() => {
              if (activeFocus.kind !== "none") {
                setFocus({ kind: "none" });
                setShowSummary(false);
              } else {
                setShowSummary((prev) => !prev);
              }
            }}
          >
            <PanelRight className="size-3.5" />
          </Button>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="Close Flow modal" onClick={onClose}>
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Full-bleed React Flow canvas with floating inspector overlay */}
      <div ref={canvasRef} className="relative min-h-0 flex-1">
        <FlowCardActionsContext value={cardActions}>
          <ReactFlow
            defaultNodes={initialNodes}
            edges={rfEdges}
            nodeTypes={nodeTypes}
            className={resolvedTheme === "dark" ? "dark" : undefined}
            fitView
            fitViewOptions={{ padding: 0.12, maxZoom: 1.05 }}
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            panOnScroll
            zoomOnScroll={false}
            zoomOnPinch
            panOnDrag
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            proOptions={{ hideAttribution: true }}
            onPaneClick={() => {
              clearHoverNow();
              setFocus({ kind: "none" });
            }}
          >
            <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              className="!rounded-lg !border !border-border !bg-popover/90"
              nodeColor={(n) => {
                const flowNode = graph.nodesById.get(n.id);
                if (flowNode === undefined) {
                  return "transparent";
                }
                if (flowNode.tone === "policy") {
                  return "#f59e0b";
                }
                if (flowNode.tone === "remove") {
                  return "#ef4444";
                }
                if (flowNode.tone === "skipped") {
                  return "#52525b";
                }
                const highlighted = activeHighlight === null || activeHighlight.nodeIds.has(flowNode.id);
                return highlighted ? "#a1a1aa" : "#27272a";
              }}
            />
          </ReactFlow>
        </FlowCardActionsContext>

        {/* Compact floating status + legend pill (bottom-left, beside Controls so it never overlaps column headers) */}
        <div className="absolute bottom-3 left-14 flex flex-wrap items-center gap-2 rounded-lg border bg-popover/90 px-2.5 py-1 text-[11px] text-muted-foreground shadow-xs backdrop-blur-xs">
          <button
            type="button"
            onClick={() => setShowSummary((prev) => !prev)}
            className="font-medium text-foreground hover:underline"
          >
            {selection.selected.length} selected
          </button>
          <span>·</span>
          <span>{graph.columnCounts.context} contexts</span>
          {tightenedCount > 0 ? (
            <>
              <span>·</span>
              <button
                type="button"
                onClick={() => setShowSummary(true)}
                className="inline-flex items-center gap-1 font-medium text-amber-600 hover:underline dark:text-amber-400"
              >
                <ShieldAlert className="size-3" />
                {tightenedCount} tightened
              </button>
            </>
          ) : null}
          <span className="hidden text-border sm:inline">|</span>
          <span className="hidden items-center gap-1 sm:inline-flex">
            <span className="h-0.5 w-3 rounded-full bg-primary" />
            On
          </span>
          <span className="hidden items-center gap-1 sm:inline-flex">
            <span className="h-0.5 w-3 border-t-2 border-dashed border-amber-500" />
            Policy
          </span>
          <span className="hidden items-center gap-1 sm:inline-flex">
            <span className="h-0.5 w-3 rounded-full bg-destructive" />
            Off
          </span>
        </div>

        {/* Floating compact right inspector — only shown when a node/resource is focused or summary toggled */}
        {inspectorOpen ? (
          <aside className="absolute top-3 right-3 bottom-3 z-10 flex w-72 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl border bg-popover/95 shadow-lg backdrop-blur-md">
            <RightInspector
              focus={activeFocus}
              graph={graph}
              selection={selection}
              names={names}
              onSelectNode={(nodeId) => setFocus({ kind: "node", nodeId })}
              onSelectResource={(resourceId, fromNodeId) => setFocus({ kind: "resource", resourceId, fromNodeId })}
              onClear={() => {
                setFocus({ kind: "none" });
                setShowSummary(false);
              }}
              onToggleExpand={toggleGroupKey}
              onEditRule={onEditRule}
              onEditContext={onEditContext}
            />
          </aside>
        ) : null}
      </div>
    </div>
  );
}

function RightInspector({
  focus,
  graph,
  selection,
  names,
  onSelectNode,
  onSelectResource,
  onClear,
  onToggleExpand,
  onEditRule,
  onEditContext,
}: {
  readonly focus: FocusState;
  readonly graph: ExplainFlowGraph;
  readonly selection: Selection.Selection;
  readonly names: Names;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onSelectResource: (resourceId: string, fromNodeId?: string) => void;
  readonly onClear: () => void;
  readonly onToggleExpand: (groupKey: string) => void;
  readonly onEditRule?: ((ruleId: string) => void) | undefined;
  readonly onEditContext?: ((contextId: string) => void) | undefined;
}) {
  if (focus.kind === "none") {
    const contextNodes = graph.nodes.filter((n) => n.column === "context");
    const tightenedEntries = selection.selected.filter((entry) => entry.tightenings.length > 0);
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-sm">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">Session summary</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Click any node to inspect its resources, or hover to highlight its path.
            </p>
          </div>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="Close summary" onClick={onClear}>
            <X className="size-3.5" />
          </Button>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <StatTile label="Selected" value={selection.selected.length} />
          <StatTile
            label="Matched rules"
            value={graph.columnCounts.rule - (graph.nodes.some((n) => n.tone === "skipped") ? graph.skippedCount : 0)}
          />
          <StatTile label="Contexts" value={contextNodes.length} />
          <StatTile
            label="Tightened"
            value={tightenedEntries.length}
            tone={tightenedEntries.length > 0 ? "policy" : "default"}
          />
        </div>

        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">Matched contexts ({contextNodes.length})</span>
          <div className="grid gap-1">
            {contextNodes.map((ctx) => (
              <button
                key={ctx.id}
                type="button"
                onClick={() => onSelectNode(ctx.id)}
                className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors hover:border-primary/50 hover:bg-accent/40"
              >
                <span className="flex min-w-0 items-center gap-1.5 font-medium">
                  <NodeIcon node={ctx} />
                  <span className="truncate">{ctx.title}</span>
                </span>
                <span className="font-mono text-muted-foreground">{ctx.count}</span>
              </button>
            ))}
          </div>
        </div>

        {tightenedEntries.length > 0 ? (
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
              Active policy tightenings ({tightenedEntries.length})
            </span>
            <div className="grid gap-1.5">
              {tightenedEntries.map((entry) => (
                <button
                  key={entry.resource.id}
                  type="button"
                  onClick={() => onSelectResource(entry.resource.id)}
                  className="grid gap-0.5 rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-amber-500/75"
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    <ShieldAlert className="size-3.5 text-amber-500" />
                    <ResourceName resource={entry.resource} />
                  </span>
                  <span className="text-muted-foreground">
                    {entry.tightenings.map((t) => policyText(t.policy)).join(" · ")}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  if (focus.kind === "resource") {
    const ref = graph.entriesById.get(focus.resourceId);
    if (ref === undefined) {
      return null;
    }
    const fromNodeId = focus.fromNodeId;
    return (
      <ResourceInspector
        entryRef={ref}
        names={names}
        backTitle={fromNodeId === undefined ? undefined : graph.nodesById.get(fromNodeId)?.title}
        onBack={fromNodeId === undefined ? undefined : () => onSelectNode(fromNodeId)}
        onClear={onClear}
        onEditRule={onEditRule}
      />
    );
  }

  const node = graph.nodesById.get(focus.nodeId);
  if (node === undefined) {
    return null;
  }
  const entity = node.entity;
  const entries: ReadonlyArray<ResourceEntryRef> = [...node.resourceIds].flatMap((id) => {
    const ref = graph.entriesById.get(id);
    return ref === undefined ? [] : [ref];
  });
  const groups = kindOrder.flatMap((kind) => {
    const items = entries
      .filter(({ entry }) => Resource.kindOf(entry.resource.spec) === kind)
      .toSorted((a, b) => a.entry.resource.name.localeCompare(b.entry.resource.name));
    return items.length === 0 ? [] : [{ kind, label: kindHeadings[kind], items }];
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-2 border-b p-4">
        <div className="grid min-w-0 gap-1">
          <div className="flex items-center gap-1.5 font-medium">
            <NodeIcon node={node} />
            <span className="truncate">{node.title}</span>
          </div>
          {node.subtitle === undefined ? null : <p className="text-xs text-muted-foreground">{node.subtitle}</p>}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {entity.kind === "rule" && onEditRule !== undefined ? (
              <Button type="button" size="xs" variant="outline" onClick={() => onEditRule(entity.id)}>
                <Pencil className="size-3" />
                Edit rule
              </Button>
            ) : null}
            {entity.kind === "context" &&
            entity.id !== "global" &&
            !entity.id.startsWith("inline:") &&
            onEditContext !== undefined ? (
              <Button type="button" size="xs" variant="outline" onClick={() => onEditContext(entity.id)}>
                <Pencil className="size-3" />
                Edit context
              </Button>
            ) : null}
            {entity.kind === "bundle" ? (
              <Link
                to="/bundles/$bundleId"
                params={{ bundleId: entity.id }}
                search={{}}
                className={cn(buttonVariants({ size: "xs", variant: "outline" }))}
              >
                <ExternalLink className="size-3" />
                Open bundle
              </Link>
            ) : null}
            {node.expandable === true ? (
              <Button type="button" size="xs" variant="outline" onClick={() => onToggleExpand(node.id)}>
                {node.expanded === true ? <Minimize2 className="size-3" /> : <Maximize2 className="size-3" />}
                {node.expanded === true ? "Collapse on canvas" : "Expand on canvas"}
              </Button>
            ) : null}
          </div>
        </div>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Clear selection" onClick={onClear}>
          <X />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        {entries.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {entity.kind === "rule" && entity.skippedReason === "disabled"
              ? "This rule is turned off. Edit it to enable."
              : "This rule did not match the current session context."}
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.kind} className="grid gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {group.label} ({group.items.length})
              </span>
              <div className="flex flex-wrap gap-1.5">
                {group.items.map(({ entry, bucket }) => (
                  <button
                    key={entry.resource.id}
                    type="button"
                    onClick={() => onSelectResource(entry.resource.id, node.id)}
                    className={cn(
                      "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors hover:border-primary/60 hover:bg-accent",
                      entry.tightenings.length > 0 && "border-amber-500/45 bg-amber-500/5",
                      bucket === "excluded" && "border-destructive/40 text-muted-foreground line-through",
                    )}
                  >
                    <ResourceName resource={entry.resource} className="truncate" />
                    {Resource.ResourceSpec.guards.McpServer(entry.resource.spec) &&
                    entry.connections.some((c) => c !== Resource.defaultConnection) ? (
                      <span className="font-mono text-[10px] text-muted-foreground">
                        @{entry.connections.join(",")}
                      </span>
                    ) : null}
                    {entry.tightenings.length > 0 ? <ShieldAlert className="size-3 shrink-0 text-amber-500" /> : null}
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function ResourceInspector({
  entryRef,
  names,
  backTitle,
  onBack,
  onClear,
  onEditRule,
}: {
  readonly entryRef: ResourceEntryRef;
  readonly names: Names;
  readonly backTitle?: string | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly onClear: () => void;
  readonly onEditRule?: ((ruleId: string) => void) | undefined;
}) {
  const { entry, bucket } = entryRef;
  const resource = entry.resource;
  const isServer = Resource.ResourceSpec.guards.McpServer(resource.spec);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-2 border-b p-4">
        <div className="grid min-w-0 gap-1">
          {onBack !== undefined && backTitle !== undefined ? (
            <button
              type="button"
              onClick={onBack}
              className="w-fit text-xs text-muted-foreground hover:text-foreground hover:underline"
            >
              ← Back to {backTitle}
            </button>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
              {kindLabels[Resource.kindOf(resource.spec)]}
            </Badge>
            <Badge
              className="h-4 px-1.5 text-[10px]"
              variant={Match.value(bucket).pipe(
                Match.when("excluded", () => "destructive" as const),
                Match.when("requestable", () => "secondary" as const),
                Match.when("selected", () => "outline" as const),
                Match.exhaustive,
              )}
            >
              {bucket}
            </Badge>
          </div>
          <ResourceName resource={resource} className="truncate text-sm font-semibold" />
          <span className="font-mono text-xs text-muted-foreground">{resource.id}</span>
          {isServer && entry.connections.length > 0 ? (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {entry.connections.map((conn) => (
                <Badge key={conn} variant="outline" className="h-4 px-1.5 font-mono text-[10px] font-normal">
                  @{conn}
                </Badge>
              ))}
            </div>
          ) : null}
          <div className="pt-1">
            {isServer ? (
              <Link
                to="/servers/$resourceId"
                params={{ resourceId: resource.id }}
                search={{}}
                className={cn(buttonVariants({ size: "xs", variant: "outline" }))}
              >
                <ExternalLink className="size-3" />
                Open MCP server
              </Link>
            ) : (
              <Link
                to="/catalog/$resourceId"
                params={{ resourceId: resource.id }}
                search={{}}
                className={cn(buttonVariants({ size: "xs", variant: "outline" }))}
              >
                <ExternalLink className="size-3" />
                Open resource
              </Link>
            )}
          </div>
        </div>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Clear trace" onClick={onClear}>
          <X />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-4 text-xs">
        <ResourceContentPreview resource={resource} />
        <span className="font-medium text-muted-foreground">Causal trace</span>
        {entry.steps.map((step, index) => (
          <div key={`${step.ruleId}-${index}`} className="grid gap-1.5 rounded-lg border bg-muted/20 p-2.5">
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant="secondary" className="h-4 gap-1 px-1.5 text-[10px] font-normal">
                {step.contextId === null ? <Globe className="size-2.5" /> : <MapPin className="size-2.5" />}
                {step.contextName ?? (step.contextId === null ? "Global" : names.contextName(step.contextId))}
              </Badge>
              <ArrowRight className="size-3 text-muted-foreground" />
              <button
                type="button"
                onClick={() => onEditRule?.(step.ruleId)}
                className={cn("font-medium text-foreground", onEditRule !== undefined && "hover:underline")}
              >
                {step.ruleName}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <ActionBadge action={step.action} />
              {step.via.length > 0 ? (
                <Badge variant="outline" className="h-4 gap-1 px-1.5 text-[10px] font-normal">
                  <Package className="size-2.5" />
                  {step.via.map((bundleId) => names.bundleName(bundleId)).join(" → ")}
                </Badge>
              ) : null}
              {step.label !== null ? (
                <Badge variant="outline" className="h-4 gap-1 px-1.5 font-mono text-[10px] font-normal">
                  <Tag className="size-2.5" />
                  {step.label}
                </Badge>
              ) : null}
              {step.connection !== null ? (
                <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px] font-normal">
                  @{step.connection}
                </Badge>
              ) : null}
              <ArrowRight className="size-3 text-muted-foreground" />
              <Badge variant={outcomeVariant(step.outcome)}>{step.outcome}</Badge>
            </div>
          </div>
        ))}
        {entry.tightenings.map((tightening, index) => (
          <div
            key={`tighten-${tightening.ruleId}-${index}`}
            className="grid gap-1 rounded-lg border border-amber-500/40 bg-amber-500/5 p-2.5"
          >
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant="secondary" className="h-4 gap-1 px-1.5 text-[10px] font-normal">
                {tightening.contextId === null ? <Globe className="size-2.5" /> : <MapPin className="size-2.5" />}
                {tightening.contextName ??
                  (tightening.contextId === null ? "Global" : names.contextName(tightening.contextId))}
              </Badge>
              <ArrowRight className="size-3 text-muted-foreground" />
              <button
                type="button"
                onClick={() => onEditRule?.(tightening.ruleId)}
                className={cn("font-medium text-foreground", onEditRule !== undefined && "hover:underline")}
              >
                {tightening.ruleName}
              </button>
            </div>
            <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300">
              <ShieldAlert className="size-3.5 shrink-0" />
              {policyText(tightening.policy)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ResourceContentPreview({ resource }: { readonly resource: Resource.Resource }) {
  const description = resource.description.trim();
  const detail = Resource.ResourceSpec.match(resource.spec, {
    Skill: () =>
      description === "" ? null : (
        <div className="grid gap-1">
          <span className="font-medium text-muted-foreground">Description</span>
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground/90">{description}</p>
        </div>
      ),
    Instructions: (spec) => {
      const content = spec.content.trim();
      if (description === "" && content === "") {
        return null;
      }
      return (
        <div className="grid gap-1.5">
          {description === "" ? null : (
            <p className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">{description}</p>
          )}
          {content === "" ? null : (
            <>
              <span className="font-medium text-muted-foreground">Instructions</span>
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border bg-muted/20 p-2.5 text-xs leading-relaxed text-foreground/90">
                {content}
              </div>
            </>
          )}
        </div>
      );
    },
    McpServer: (spec) => (
      <div className="grid gap-1">
        <span className="font-medium text-muted-foreground">Endpoint</span>
        <span className="break-all font-mono text-[11px] text-foreground/90">{spec.url}</span>
        {description === "" ? null : (
          <p className="whitespace-pre-wrap pt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        )}
      </div>
    ),
    Prompt: (spec) => {
      const template = spec.template.trim();
      if (description === "" && template === "") {
        return null;
      }
      return (
        <div className="grid gap-1.5">
          {description === "" ? null : (
            <p className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">{description}</p>
          )}
          {template === "" ? null : (
            <>
              <span className="font-medium text-muted-foreground">Template</span>
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border bg-muted/20 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                {template}
              </div>
            </>
          )}
        </div>
      );
    },
  });

  if (detail === null) {
    return null;
  }

  return <div className="border-b pb-3">{detail}</div>;
}

function StatTile({
  label,
  value,
  tone = "default",
}: {
  readonly label: string;
  readonly value: number;
  readonly tone?: "default" | "policy";
}) {
  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2",
        tone === "policy" ? "border-amber-500/40 bg-amber-500/5" : "bg-muted/20",
      )}
    >
      <div className="font-mono text-lg leading-tight font-semibold">{value}</div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
    </div>
  );
}
