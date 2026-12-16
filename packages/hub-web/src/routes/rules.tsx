import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Check, ChevronDown, Globe, Layers, MapPin, Pencil, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import * as Api from "#/api/Api.ts";
import { usePageCanvas } from "#/components/app-shell.tsx";
import { ConditionChips, useManages, useNames, useTeamMode } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ContextDialog, ContextDialogSearch, useContextDialogs } from "#/components/context-editor.tsx";
import { ContextPicker, contextKey, ContextSearch, requestOf } from "#/components/context-picker.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { ExplainFlow } from "#/components/explain-flow.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RuleDialog, RuleRow, RuleSearch, useRuleDialogs } from "#/components/rules.tsx";
import { SelectionView } from "#/components/selection-view.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { cn } from "cn";

const RulesTab = Schema.Literals(["rules", "contexts", "preview", "flow"]);
type RulesTab = typeof RulesTab.Type;

const RulesPageSearch = Schema.Struct({
  tab: Schema.optional(RulesTab),
  ...RuleSearch.fields,
  ...ContextDialogSearch.fields,
  ...ContextSearch.fields,
});

export const Route = createFileRoute("/rules")({
  head: () => ({ meta: [{ title: pageTitle("Rules & Contexts") }] }),
  validateSearch: Schema.toStandardSchemaV1(RulesPageSearch),
  component: RulesPage,
});

interface RuleGroup {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly contextId: NamedContext.ContextId | null;
  readonly icon: "global" | "context" | "custom";
  readonly rules: ReadonlyArray<Rule.Rule>;
}

function RulesPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const names = useNames();
  const manages = useManages();
  const teamMode = useTeamMode();
  const rulesQuery = useQuery(Api.rules);
  const contextsQuery = useQuery(Api.contexts);
  const membersQuery = useQuery({ ...Api.members, enabled: manages && teamMode });
  const ruleDialogs = useRuleDialogs();
  const contextDialogs = useContextDialogs();

  const tab = search.tab ?? "rules";
  const setTab = (next: RulesTab) => void navigate({ search: (prev) => ({ ...prev, tab: next }), replace: true });

  const allRules = rulesQuery.data ?? [];
  const allContexts = contextsQuery.data ?? [];

  const canEditRule = (rule: Rule.Rule): boolean => Rule.Owner.guards.User(rule.owner) || manages;
  const canEditContext = (ctx: NamedContext.NamedContext): boolean => ctx.ownerId !== null || manages;

  const groups: ReadonlyArray<RuleGroup> = [
    {
      key: "global",
      title: "Global",
      description: "Applies everywhere unless a more specific context or higher-priority rule overrides it.",
      contextId: null,
      icon: "global",
      rules: allRules.filter((rule) => rule.contextId === null && Rule.conditionCount(rule.when) === 0),
    },
    ...allContexts.map((ctx) => ({
      key: `ctx:${ctx.id}`,
      title: ctx.name,
      description: ctx.description === "" ? "Named context" : ctx.description,
      contextId: ctx.id,
      icon: "context" as const,
      rules: allRules.filter((rule) => rule.contextId === ctx.id),
    })),
    {
      key: "custom",
      title: "Custom conditions",
      description: "Rules targeting inline paths, repositories, or signals directly without a named context.",
      contextId: null,
      icon: "custom",
      rules: allRules.filter((rule) => rule.contextId === null && Rule.conditionCount(rule.when) > 0),
    },
  ];
  const visibleGroups = groups.filter((group) => group.rules.length > 0 || group.key === "global");

  const ruleCountForContext = (contextId: NamedContext.ContextId) =>
    allRules.filter((rule) => rule.contextId === contextId).length;

  return (
    <>
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(RulesTab.literals.find((candidate) => candidate === value) ?? "rules")}
      >
        <PageHeader
          title="Rules & Contexts"
          beside={
            <TabsList>
              <TabsTrigger value="rules" className="px-3">
                Rules ({allRules.length})
              </TabsTrigger>
              <TabsTrigger value="contexts" className="px-3">
                Contexts ({allContexts.length})
              </TabsTrigger>
              <TabsTrigger value="preview" className="px-3">
                Preview & Explain
              </TabsTrigger>
              <TabsTrigger value="flow" className="px-3">
                Flow
              </TabsTrigger>
            </TabsList>
          }
          description="Define named places (contexts) and named rules that turn resources on, offer them on request, turn them off, or tighten tool policies."
        >
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => contextDialogs.open({ context: "new" })}>
              <MapPin />
              New context
            </Button>
            <Button onClick={() => ruleDialogs.open({ rule: "new" })}>
              <Plus />
              Add rule
            </Button>
          </div>
        </PageHeader>

        <TabsContent value="rules" className="grid gap-4">
          <LoadAlert query={rulesQuery} what="the rules" />
          <LoadAlert query={contextsQuery} what="the contexts" />
          {rulesQuery.isPending ? <ListSkeleton rows={3} /> : null}
          {rulesQuery.isSuccess && allRules.length === 0 ? (
            <EmptyState
              icon={SlidersHorizontal}
              title="No rules yet"
              description="Create your first rule to choose which MCP servers, skills, instructions, and prompts your harnesses receive."
            >
              <Button onClick={() => ruleDialogs.open({ rule: "new" })}>
                <Plus />
                Add rule
              </Button>
            </EmptyState>
          ) : null}
          {rulesQuery.isSuccess && allRules.length > 0
            ? visibleGroups.map((group) => (
                <Card key={group.key} className="gap-0 py-0">
                  <CardHeader className="py-3.5">
                    <CardTitle className="flex items-center gap-2 text-sm">
                      {Match.value(group.icon).pipe(
                        Match.when("global", () => <Globe className="size-4 text-muted-foreground" />),
                        Match.when("context", () => <MapPin className="size-4 text-muted-foreground" />),
                        Match.when("custom", () => <Layers className="size-4 text-muted-foreground" />),
                        Match.exhaustive,
                      )}
                      <span>{group.title}</span>
                      <InfoTip label={`About ${group.title}`}>{group.description}</InfoTip>
                      <span className="font-normal text-muted-foreground">{group.rules.length}</span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="divide-y border-t px-0">
                    {group.rules.length === 0 ? (
                      <p className="px-4 py-4 text-sm text-muted-foreground">No global rules yet.</p>
                    ) : (
                      group.rules.map((rule) => (
                        <RuleRow
                          key={rule.id}
                          rule={rule}
                          names={names}
                          owner={
                            teamMode || !Rule.Owner.guards.User(rule.owner) ? names.ownerLabel(rule.owner) : undefined
                          }
                          showContext={group.icon === "custom"}
                          editable={canEditRule(rule)}
                          onEdit={() => ruleDialogs.open({ rule: rule.id })}
                          onDelete={() => ruleDialogs.open({ deleteRule: rule.id })}
                        />
                      ))
                    )}
                  </CardContent>
                </Card>
              ))
            : null}
        </TabsContent>

        <TabsContent value="contexts" className="grid gap-4">
          <LoadAlert query={contextsQuery} what="the contexts" />
          {contextsQuery.isPending ? <ListSkeleton rows={2} /> : null}
          {contextsQuery.isSuccess && allContexts.length === 0 ? (
            <EmptyState
              icon={MapPin}
              title="No contexts yet"
              description="Name a place once (like Work · Acme matching a directory or Git remote) and target it from as many rules as you like."
            >
              <Button onClick={() => contextDialogs.open({ context: "new" })}>
                <Plus />
                New context
              </Button>
            </EmptyState>
          ) : null}
          {allContexts.length === 0 ? null : (
            <div className="grid gap-3">
              {allContexts.map((ctx) => {
                const count = ruleCountForContext(ctx.id);
                const editable = canEditContext(ctx);
                return (
                  <Card key={ctx.id} className="gap-2 py-4">
                    <CardHeader>
                      <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
                        <MapPin className="size-4 text-muted-foreground" />
                        <span>{ctx.name}</span>
                        <span className="font-mono text-xs font-normal text-muted-foreground">{ctx.id}</span>
                        {teamMode ? (
                          <Badge variant="outline" className="font-normal">
                            {ctx.ownerId === null ? "Organization" : "Personal"}
                          </Badge>
                        ) : null}
                        <Badge variant="secondary" className="font-normal">
                          {count} rule{count === 1 ? "" : "s"}
                        </Badge>
                      </CardTitle>
                      {ctx.description === "" ? null : <CardDescription>{ctx.description}</CardDescription>}
                      {editable ? (
                        <CardAction className="flex gap-1">
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`Edit context ${ctx.name}`}
                            title="Edit"
                            onClick={() => contextDialogs.open({ context: ctx.id })}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`Delete context ${ctx.name}`}
                            title="Delete"
                            onClick={() => contextDialogs.open({ deleteContext: ctx.id })}
                          >
                            <Trash2 />
                          </Button>
                        </CardAction>
                      ) : null}
                    </CardHeader>
                    <CardContent className="grid gap-1.5">
                      {ctx.clauses.map((clause, index) => (
                        <div key={index} className="flex flex-wrap items-center gap-1.5 text-xs">
                          {index > 0 ? <span className="font-medium text-muted-foreground">OR</span> : null}
                          <ConditionChips when={clause} />
                        </div>
                      ))}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent value="preview">
          <TryContextTab
            view="preview"
            rules={allRules}
            contexts={allContexts}
            onEditRule={(ruleId) => ruleDialogs.open({ rule: ruleId })}
            onEditContext={(contextId) => contextDialogs.open({ context: contextId })}
          />
        </TabsContent>

        <TabsContent value="flow">
          <TryContextTab
            view="flow"
            rules={allRules}
            contexts={allContexts}
            onEditRule={(ruleId) => ruleDialogs.open({ rule: ruleId })}
            onEditContext={(contextId) => contextDialogs.open({ context: contextId })}
          />
        </TabsContent>
      </Tabs>

      <RuleDialog
        dialogs={ruleDialogs}
        rules={allRules}
        names={names}
        defaults={{ owner: Rule.Owner.cases.User.make({}) }}
        members={manages && teamMode ? (membersQuery.data ?? []) : undefined}
      />
      <ContextDialog dialogs={contextDialogs} names={names} />
    </>
  );
}

const partitionQuickContexts = (contexts: ReadonlyArray<NamedContext.NamedContext>) => {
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

/**
 * Preview & Explain and Flow: the same context picker and summary in the same place, so switching between them only
 * swaps what sits below. The tried context lives in the URL, which both tabs read.
 */
function TryContextTab({
  view,
  rules,
  contexts,
  onEditRule,
  onEditContext,
}: {
  readonly view: "preview" | "flow";
  readonly rules: ReadonlyArray<Rule.Rule>;
  readonly contexts: ReadonlyArray<NamedContext.NamedContext>;
  readonly onEditRule: (ruleId: string) => void;
  readonly onEditContext: (contextId: string) => void;
}) {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const names = useNames();
  const clients = useQuery(Api.clients);
  const sources = useQuery(Api.skillSources);
  const connections = useQuery(Api.connections);
  const [context, setContext] = useState<ContextSearch>(() => ({
    client: search.client,
    path: search.path,
    remote: search.remote,
    signals: search.signals,
  }));
  const applyContext = (next: ContextSearch) => {
    setContext(next);
    void navigate({
      search: (prev) => ({
        ...prev,
        tab: view,
        client: next.client,
        path: next.path,
        remote: next.remote,
        signals: next.signals,
      }),
      replace: true,
    });
  };
  const selection = useQuery({
    ...Api.selection(requestOf(context, clients.data ?? [])),
    enabled: clients.isSuccess || clients.isError,
    placeholderData: keepPreviousData,
  });

  const { places, signalContexts } = partitionQuickContexts(contexts);
  const activeSignals = context.signals ?? [];
  const toggleSignalGroup = (signals: ReadonlyArray<string>) => {
    const allOn = signals.every((s) => activeSignals.includes(s));
    const next = allOn
      ? activeSignals.filter((s) => !signals.includes(s))
      : [...new Set([...activeSignals, ...signals])];
    applyContext({ ...context, signals: next.length === 0 ? undefined : next });
  };
  // Quick switches between named contexts: one location at a time, signal contexts toggled on top.
  // In a column on the flow canvas, in a row above the preview.
  const quickContexts = (column: boolean) =>
    contexts.length === 0 ? null : (
      <>
        <div
          role="group"
          aria-label="Location context"
          className={cn(
            "items-center gap-0.5",
            column ? "flex flex-col items-stretch" : "inline-flex flex-wrap rounded-lg border bg-muted/50 p-0.5",
          )}
        >
          <button
            type="button"
            onClick={() => applyContext({ ...context, path: undefined, remote: undefined })}
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs transition-colors",
              column && "h-7 w-full",
              context.path === undefined && context.remote === undefined
                ? column
                  ? "bg-accent font-medium text-foreground"
                  : "bg-primary font-medium text-primary-foreground shadow-xs"
                : cn("text-muted-foreground hover:text-foreground", column && "hover:bg-accent/60"),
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
                  column && "h-7 w-full",
                  active
                    ? column
                      ? "bg-accent font-medium text-foreground"
                      : "bg-primary font-medium text-primary-foreground shadow-xs"
                    : cn("text-muted-foreground hover:text-foreground", column && "hover:bg-accent/60"),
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
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs transition-colors",
                column
                  ? cn(
                      "h-7 w-full",
                      active
                        ? "bg-primary/15 font-medium text-primary"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )
                  : active
                    ? "border border-primary bg-primary/15 font-medium text-primary"
                    : "border border-dashed border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground",
              )}
            >
              {active ? <Check className="size-3" /> : <Plus className="size-3" />}
              {sc.ctx.name}
            </button>
          );
        })}
      </>
    );
  const [customOpen, setCustomOpen] = useState(false);
  const picker = (
    <ContextPicker key={contextKey(context)} search={context} submitLabel="Preview" onApply={applyContext} />
  );

  if (view === "flow") {
    return (
      <FlowCanvas
        alerts={
          <>
            <LoadAlert query={clients} what="your clients" />
            <LoadAlert query={selection} what="the preview" />
          </>
        }
        selection={selection.data}
        pending={selection.isPending}
        fetching={selection.isFetching}
        toolbarStart={
          <>
            <span className="px-1 pt-0.5 text-[11px] font-medium text-muted-foreground">Context</span>
            {quickContexts(true)}
            <span className="my-0.5 h-px bg-border" />
            <button
              type="button"
              onClick={() => setCustomOpen((open) => !open)}
              aria-expanded={customOpen}
              className="inline-flex h-7 w-full items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <SlidersHorizontal className="size-3" />
              <span className="flex-1 text-left">Custom</span>
              <ChevronDown className={cn("size-3 transition-transform", customOpen && "rotate-180")} />
            </button>
            {/* Rows animate from 0fr to 1fr, so the form slides open at the panel's own width. */}
            <div
              className={cn(
                "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
                customOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
              )}
              inert={!customOpen}
            >
              <div className="min-h-0 overflow-hidden">
                <ContextPicker
                  key={contextKey(context)}
                  className="px-1 pt-1.5 pb-1 text-xs [&_label]:text-xs [&_label]:font-normal [&_label]:text-muted-foreground"
                  layout="column"
                  search={context}
                  submitLabel="Apply"
                  onApply={applyContext}
                />
              </div>
            </div>
          </>
        }
        rules={rules}
        names={names}
        onEditRule={onEditRule}
        onEditContext={onEditContext}
      />
    );
  }

  return (
    <div className="grid gap-4">
      <Card className="gap-3 py-4">
        <CardContent className="grid gap-3">
          {contexts.length === 0 ? null : (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted-foreground">Try context:</span>
              {quickContexts(false)}
            </div>
          )}
          {picker}
        </CardContent>
      </Card>
      <LoadAlert query={clients} what="your clients" />
      <LoadAlert query={selection} what="the preview" />
      {selection.isPending ? <Loading /> : null}
      {selection.data === undefined ? null : (
        <div className="grid gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/25 px-4 py-2.5">
            <span className="text-xs text-muted-foreground">
              <strong className="font-medium text-foreground">{selection.data.selected.length}</strong> selected
              {selection.data.requestable.length > 0 ? ` · ${selection.data.requestable.length} on request` : ""}
              {selection.data.excluded.length > 0 ? ` · ${selection.data.excluded.length} excluded` : ""}
            </span>
          </div>
          <SelectionView
            selection={selection.data}
            names={names}
            whose="Your"
            sources={sources.data ?? []}
            connections={connections.data}
          />
        </div>
      )}
    </div>
  );
}

/** The flow, filling the window below the page header edge to edge. */
function FlowCanvas({
  alerts,
  selection,
  pending,
  fetching,
  toolbarStart,
  rules,
  names,
  onEditRule,
  onEditContext,
}: {
  readonly alerts: ReactNode;
  readonly selection: Selection.Selection | undefined;
  readonly pending: boolean;
  readonly fetching: boolean;
  readonly toolbarStart: ReactNode;
  readonly rules: ReadonlyArray<Rule.Rule>;
  readonly names: Names;
  readonly onEditRule: (ruleId: string) => void;
  readonly onEditContext: (contextId: string) => void;
}) {
  const slot = usePageCanvas();
  if (slot === null) {
    return null;
  }
  return createPortal(
    <div className="flex h-full min-h-0 flex-col border-t">
      {alerts}
      {selection === undefined ? (
        pending ? (
          <Loading />
        ) : null
      ) : (
        <ExplainFlow
          className="min-h-0 flex-1 rounded-none border-0"
          toolbarStart={toolbarStart}
          selection={selection}
          fetching={fetching}
          rules={rules}
          names={names}
          onEditRule={onEditRule}
          onEditContext={onEditContext}
        />
      )}
    </div>,
    slot,
  );
}
