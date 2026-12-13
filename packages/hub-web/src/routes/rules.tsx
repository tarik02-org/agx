import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Rule from "@agx-hub/domain/Rule";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Globe, Layers, MapPin, Pencil, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { ConditionChips, useManages, useNames, useTeamMode } from "#/components/config.tsx";
import { ContextDialog, ContextDialogSearch, useContextDialogs } from "#/components/context-editor.tsx";
import { ContextPicker, contextKey, ContextSearch, requestOf } from "#/components/context-picker.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RuleDialog, RuleRow, RuleSearch, useRuleDialogs } from "#/components/rules.tsx";
import { SelectionView } from "#/components/selection-view.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";

const RulesTab = Schema.Literals(["rules", "contexts", "preview"]);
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
      <PageHeader
        title="Rules & Contexts"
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
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(RulesTab.literals.find((candidate) => candidate === value) ?? "rules")}
      >
        <TabsList className="mb-4">
          <TabsTrigger value="rules" className="px-3">
            Rules ({allRules.length})
          </TabsTrigger>
          <TabsTrigger value="contexts" className="px-3">
            Contexts ({allContexts.length})
          </TabsTrigger>
          <TabsTrigger value="preview" className="px-3">
            Preview & Explain
          </TabsTrigger>
        </TabsList>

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
                      <span className="font-normal text-muted-foreground">{group.rules.length}</span>
                    </CardTitle>
                    <CardDescription>{group.description}</CardDescription>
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
          <PreviewTab />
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

function PreviewTab() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const names = useNames();
  const clients = useQuery(Api.clients);
  const sources = useQuery(Api.skillSources);
  const connections = useQuery(Api.connections);
  const context: ContextSearch = {
    client: search.client,
    path: search.path,
    remote: search.remote,
    signals: search.signals,
  };
  const selection = useQuery({
    ...Api.selection(requestOf(context, clients.data ?? [])),
    enabled: clients.isSuccess || clients.isError,
  });
  return (
    <div className="grid gap-6">
      <Card>
        <CardContent>
          <ContextPicker
            key={contextKey(context)}
            search={context}
            submitLabel="Preview"
            onApply={(next) =>
              void navigate({
                search: (prev) => ({
                  ...prev,
                  tab: "preview",
                  client: next.client,
                  path: next.path,
                  remote: next.remote,
                  signals: next.signals,
                }),
              })
            }
          />
        </CardContent>
      </Card>
      <LoadAlert query={clients} what="your clients" />
      <LoadAlert query={selection} what="the preview" />
      {selection.isPending ? <Loading /> : null}
      {selection.data === undefined ? null : (
        <SelectionView
          selection={selection.data}
          names={names}
          whose="Your"
          sources={sources.data ?? []}
          connections={connections.data}
        />
      )}
    </div>
  );
}
