import * as Resource from "@agx-hub/domain/Resource";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Navigate, useNavigate } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Code, Eye, GitCompare, Trash2, Undo2 } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Resources from "#/api/Resources.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import { kindLabels, useManages } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { CodeEditor, InstructionDiff } from "#/components/lazy-code.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { ResourceEditor } from "#/components/resource-editor.tsx";
import type { EditorKind } from "#/components/resource-editor.tsx";
import { useSearchDialogs } from "#/components/route-dialog.tsx";
import { RuleSearch } from "#/components/rules.tsx";
import { Sharing } from "#/components/sharing.tsx";
import { PreviewSearch } from "#/components/system-prompt-preview.tsx";
import { summaryOf } from "#/components/system-prompt-edit.ts";
import { servedSkillName, SkillName } from "#/components/skill-name.tsx";
import { MarkdownView } from "#/components/skills.tsx";
import { TagBadges } from "#/components/tags.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent } from "#/components/ui/card.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "#/components/ui/table.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { isMarkdownMode, markdownModeSetting, useStored } from "#/lib/local-storage.ts";

const ItemTab = Schema.Literals(["details", "history", "compare", "sharing"]);
type ItemTab = typeof ItemTab.Type;
const decodeTab = Schema.decodeUnknownOption(ItemTab);

const CompareFrom = Schema.Union([Resource.InstructionVersionNumber, Schema.Literal("none")]);

const CatalogDialogs = Schema.Struct({
  delete: Schema.optional(Schema.Literal("resource")),
  /** The confirmation of rolling an instructions resource back to this version is open. */
  rollback: Schema.optional(Resource.InstructionVersionNumber),
});

const CatalogSearch = Schema.Struct({
  tab: Schema.optional(ItemTab),
  /** An earlier instructions version shown on the Details tab; the current editable one when absent. */
  version: Schema.optional(Resource.InstructionVersionNumber),
  /** The instructions versions compared: older (or `"none"` for empty) and newer. */
  from: Schema.optional(CompareFrom),
  to: Schema.optional(Resource.InstructionVersionNumber),
  ...CatalogDialogs.fields,
  /** The rule dialog of the Sharing tab's assignments. */
  ...RuleSearch.fields,
  /** A system prompt edit's preview. */
  ...PreviewSearch.fields,
});

export const Route = createFileRoute("/catalog/$resourceId")({
  head: () => ({ meta: [{ title: pageTitle("Catalog") }] }),
  validateSearch: Schema.toStandardSchemaV1(CatalogSearch),
  component: CatalogItem,
});

/** The list page a kind belongs to. */
const listOf = (kind: EditorKind) =>
  Match.value(kind).pipe(
    Match.when("Instructions", () => ({ to: "/instructions" as const, label: "Instructions" })),
    Match.when("Prompt", () => ({ to: "/prompts" as const, label: "Prompts" })),
    Match.when("Skill", () => ({ to: "/skills" as const, label: "Skills" })),
    Match.when("SystemPrompt", () => ({ to: "/system-prompts" as const, label: "System prompts" })),
    Match.exhaustive,
  );

function CatalogItem() {
  const { resourceId } = Route.useParams();
  const resources = useQuery(Api.resources);
  const me = useQuery(Api.me);
  const manages = useManages();
  const resource = resources.data?.find((candidate) => candidate.id === resourceId);

  if (resource === undefined) {
    return (
      <>
        <PageHeader title="Catalog" />
        {resources.isPending ? (
          <Loading />
        ) : resources.isError ? (
          <LoadAlert query={resources} what="it" />
        ) : (
          <ErrorAlert error={new Resource.ResourceNotFound({ resourceId })} title="Could not open it" />
        )}
      </>
    );
  }
  if (Resource.ResourceSpec.guards.McpServer(resource.spec)) {
    return <Navigate to="/servers/$resourceId" params={{ resourceId }} search={{}} replace />;
  }
  const kind: EditorKind = resource.spec._tag;
  const editable = manages || (resource.ownerId !== null && resource.ownerId === me.data?.user.id);
  return <CatalogResource resource={resource} kind={kind} editable={editable} />;
}

function CatalogResource({
  resource,
  kind,
  editable,
}: {
  readonly resource: Resource.Resource;
  readonly kind: EditorKind;
  readonly editable: boolean;
}) {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const goTo = useNavigate();
  const dialogs = useSearchDialogs(CatalogDialogs);
  const queryClient = useQueryClient();
  const isInstructions = kind === "Instructions";
  // The header slot the details form puts its Save button in.
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const history = useQuery({ ...Api.instructionHistory(resource.id), enabled: isInstructions });
  const list = listOf(kind);
  const rawTab = search.tab ?? "details";
  const tab: ItemTab = !isInstructions && (rawTab === "history" || rawTab === "compare") ? "details" : rawTab;
  const served = servedSkillName(resource);
  const entries = history.data?.entries ?? [];
  const rollbackTarget =
    isInstructions && editable && search.rollback !== undefined
      ? entries.find((entry) => entry.version === search.rollback && !entry.current)
      : undefined;

  return (
    <>
      <PageHeader
        title={resource.name}
        crumbs={[{ label: list.label, link: { to: list.to } }]}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{kindLabels[Resource.kindOf(resource.spec)]}</Badge>
            <span className="font-mono">{resource.id}</span>
            {Resource.ResourceSpec.guards.SystemPrompt(resource.spec) ? (
              <Badge variant="outline">{summaryOf(resource.spec)}</Badge>
            ) : null}
            {served === undefined ? null : (
              <span>
                served as <SkillName name={served} className="text-foreground" />
              </span>
            )}
            <TagBadges resource={resource} />
          </span>
        }
      >
        {editable ? (
          <Button variant="ghost" onClick={() => dialogs.open({ delete: "resource" })}>
            <Trash2 />
            Delete
          </Button>
        ) : null}
        {/* The details form's Save button lands here. */}
        {editable && tab === "details" && !(isInstructions && search.version !== undefined) ? (
          <span ref={setActions} className="contents" />
        ) : null}
      </PageHeader>
      <Tabs
        value={tab}
        onValueChange={(value) => {
          const next = Option.getOrElse(decodeTab(value), () => "details" as const);
          void navigate({
            search: (prev) => ({ ...prev, tab: next === "details" ? undefined : next }),
            replace: true,
          });
        }}
      >
        <TabsList className="mb-4">
          <TabsTrigger value="details" className="px-3">
            Details
          </TabsTrigger>
          {isInstructions ? (
            <>
              <TabsTrigger value="history" className="px-3">
                History
              </TabsTrigger>
              <TabsTrigger value="compare" className="px-3">
                Compare
              </TabsTrigger>
            </>
          ) : null}
          <TabsTrigger value="sharing" className="px-3">
            Sharing
          </TabsTrigger>
        </TabsList>
        <TabsContent value="details">
          {isInstructions && search.version !== undefined ? (
            <InstructionVersionView
              resource={resource}
              version={search.version}
              entries={entries}
              history={history}
              editable={editable}
            />
          ) : (
            <Card>
              <CardContent>
                <ResourceEditor
                  key={resource.updatedAt.epochMilliseconds}
                  kind={kind}
                  resource={resource}
                  editable={editable}
                  onSaved={() => undefined}
                  actions={actions}
                  preview={{
                    search: { captured: search.captured, others: search.others },
                    onSearch: (patch) => void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true }),
                  }}
                />
              </CardContent>
            </Card>
          )}
        </TabsContent>
        {isInstructions ? (
          <>
            <TabsContent value="history">
              <InstructionHistoryView entries={entries} history={history} editable={editable} />
            </TabsContent>
            <TabsContent value="compare">
              <InstructionCompareView resourceId={resource.id} entries={entries} history={history} />
            </TabsContent>
          </>
        ) : null}
        <TabsContent value="sharing">
          <Card>
            <CardContent>
              <Sharing resource={resource} />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        value={search.delete === "resource" && editable ? resource : undefined}
        onClose={dialogs.close}
        title={(shown) => `Delete ${shown.name}?`}
        description={() =>
          "Harnesses stop getting it, and bundles and rules that name it let go of it. This cannot be undone."
        }
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        errorTitle={(shown) => `Could not delete ${shown.name}`}
        onConfirm={(shown) => runtime.runPromise(Resources.remove(shown.id))}
        // Away first: refreshing the resources while its page is open would show it missing.
        onDone={() =>
          void goTo({ to: list.to }).then(() =>
            Promise.all([
              queryClient.invalidateQueries({ queryKey: Api.keys.resources }),
              queryClient.invalidateQueries({ queryKey: Api.keys.bundles }),
              queryClient.invalidateQueries({ queryKey: Api.keys.rules }),
              queryClient.invalidateQueries({ queryKey: Api.keys.selection }),
            ]),
          )
        }
      />
      <ConfirmDialog
        value={rollbackTarget}
        onClose={dialogs.close}
        destructive={false}
        title={(entry) => `Roll ${resource.name} back to v${entry.version}?`}
        description={(entry) =>
          `agx hub saves a new version of ${resource.name} equal to v${entry.version}; the history keeps every version.`
        }
        confirmLabel="Roll back"
        pendingLabel="Rolling back…"
        errorTitle={() => "Could not roll back"}
        onConfirm={(entry) => runtime.runPromise(Resources.rollback(resource.id, entry.version))}
        invalidates={[Api.keys.resources, Api.keys.selection]}
        onDone={
          search.version === undefined
            ? undefined
            : () =>
                void navigate({
                  search: (prev) => ({ ...prev, rollback: undefined, version: undefined }),
                  replace: true,
                })
        }
      />
    </>
  );
}

function InstructionNote({ entry }: { readonly entry: Resource.InstructionVersion }) {
  return (
    <span className="text-sm">
      {entry.message ?? (
        <span className="text-muted-foreground">{entry.version === 1 ? "Initial version" : "Saved"}</span>
      )}
      {entry.author === null ? null : <span className="ml-2 text-xs text-muted-foreground">{entry.author.name}</span>}
    </span>
  );
}

/** Read-only view of an earlier saved version of an instructions resource. */
function InstructionVersionView({
  resource,
  version,
  entries,
  history,
  editable,
}: {
  readonly resource: Resource.Resource;
  readonly version: number;
  readonly entries: ReadonlyArray<Resource.InstructionVersion>;
  readonly history: {
    readonly error: unknown;
    readonly refetch: () => void;
    readonly isFetching: boolean;
    readonly isPending: boolean;
  };
  readonly editable: boolean;
}) {
  const navigate = Route.useNavigate();
  const dialogs = useSearchDialogs(CatalogDialogs);
  const [markdownMode, setMarkdownMode] = useStored(markdownModeSetting, "rendered");
  const entry = entries.find((candidate) => candidate.version === version);
  const current = entries.find((candidate) => candidate.current);

  if (history.isPending) {
    return <Loading />;
  }
  if (entry === undefined) {
    return (
      <div className="grid gap-3">
        <LoadAlert query={history} what="the history" />
        {history.error === null ? (
          <ErrorAlert
            error={new Resource.InstructionVersionNotFound({ resourceId: resource.id, version })}
            title={`Could not open v${version}`}
          >
            <div className="mt-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => void navigate({ search: (prev) => ({ ...prev, version: undefined }) })}
              >
                Show current version
              </Button>
            </div>
          </ErrorAlert>
        ) : null}
      </div>
    );
  }
  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-4 py-2.5 text-sm">
        <span className="text-muted-foreground">
          Showing <span className="font-mono text-foreground">v{entry.version}</span>
          {entry.current ? " (current)" : ", not the current version"} · {formatDate(entry.createdAt)}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigate({ search: (prev) => ({ ...prev, version: undefined }) })}
          >
            {editable ? "Edit current" : "Show current"}
          </Button>
          {current !== undefined && !entry.current ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void navigate({
                  search: (prev) => ({ ...prev, tab: "compare", from: entry.version, to: current.version }),
                })
              }
            >
              <GitCompare />
              Compare with current
            </Button>
          ) : null}
          {editable && !entry.current ? (
            <Button size="sm" variant="outline" onClick={() => dialogs.open({ rollback: entry.version })}>
              <Undo2 />
              Roll back
            </Button>
          ) : null}
        </div>
      </div>
      <Card className="min-w-0 gap-0 overflow-hidden py-0">
        <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-4 py-2.5">
          <span className="font-medium">{entry.name}</span>
          <Badge variant="outline">order {entry.order}</Badge>
          <span className="ml-auto flex items-center gap-2">
            <ToggleGroup
              size="sm"
              variant="outline"
              spacing={0}
              aria-label="Show Markdown"
              value={[markdownMode]}
              onValueChange={(next: Array<string>) => {
                const picked = next[0];
                if (isMarkdownMode(picked)) {
                  setMarkdownMode(picked);
                }
              }}
            >
              <ToggleGroupItem value="rendered" className="h-6 px-1.5" title="Rendered" aria-label="Rendered">
                <Eye className="size-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem value="source" className="h-6 px-1.5" title="Source" aria-label="Source">
                <Code className="size-3.5" />
              </ToggleGroupItem>
            </ToggleGroup>
            <Badge variant="outline" className="font-mono">
              v{entry.version}
            </Badge>
          </span>
        </div>
        {entry.description !== "" || entry.message !== null || entry.author !== null ? (
          <div className="grid gap-1 border-b px-4 py-3 text-sm">
            {entry.description === "" ? null : <p className="text-muted-foreground">{entry.description}</p>}
            <div>
              <InstructionNote entry={entry} />
            </div>
          </div>
        ) : null}
        {markdownMode === "source" ? (
          <CodeEditor
            key={`${resource.id}-v${entry.version}`}
            path={`${resource.id}.md`}
            value={entry.content}
            readOnly
            className="min-h-64 rounded-none border-0"
          />
        ) : (
          <div className="p-4">
            <MarkdownView markdown={entry.content} />
          </div>
        )}
      </Card>
    </div>
  );
}

/** Every saved version of an instructions resource: who made each, when and why, to view, compare or roll back to. */
function InstructionHistoryView({
  entries,
  history,
  editable,
}: {
  readonly entries: ReadonlyArray<Resource.InstructionVersion>;
  readonly history: {
    readonly error: unknown;
    readonly refetch: () => void;
    readonly isFetching: boolean;
    readonly isPending: boolean;
  };
  readonly editable: boolean;
}) {
  const navigate = Route.useNavigate();
  const dialogs = useSearchDialogs(CatalogDialogs);

  return (
    <div className="grid gap-3">
      <LoadAlert query={history} what="the history" />
      {history.isPending ? <Loading /> : null}
      <Card className="py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Version</TableHead>
              <TableHead>Change</TableHead>
              <TableHead>When</TableHead>
              <TableHead className="w-0 pr-4" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map((entry, index) => {
              const previous = entries[index + 1];
              return (
                <TableRow key={entry.version}>
                  <TableCell className="pl-4">
                    <span className="font-mono text-xs">v{entry.version}</span>
                    {entry.current ? (
                      <Badge className="ml-2" variant="default">
                        current
                      </Badge>
                    ) : null}
                    <div className="mt-0.5 text-xs text-muted-foreground">order {entry.order}</div>
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <InstructionNote entry={entry} />
                  </TableCell>
                  <TableCell className="text-xs">{formatDate(entry.createdAt)}</TableCell>
                  <TableCell className="pr-4">
                    <div className="flex justify-end gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          void navigate({
                            search: (prev) => ({
                              ...prev,
                              tab: undefined,
                              version: entry.current ? undefined : entry.version,
                            }),
                          })
                        }
                      >
                        <Eye />
                        View
                      </Button>
                      {previous === undefined ? null : (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            void navigate({
                              search: (prev) => ({
                                ...prev,
                                tab: "compare",
                                from: previous.version,
                                to: entry.version,
                              }),
                            })
                          }
                        >
                          <GitCompare />
                          Changes
                        </Button>
                      )}
                      {editable && !entry.current ? (
                        <Button size="sm" variant="outline" onClick={() => dialogs.open({ rollback: entry.version })}>
                          <Undo2 />
                          Roll back
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

const versionChoice = (entry: Resource.InstructionVersion) => ({
  value: String(entry.version),
  label: `v${entry.version} · ${entry.message ?? (entry.version === 1 ? "Initial version" : "Saved")}`,
  detail: formatDate(entry.createdAt),
});

/** Two versions of an instructions resource side by side: what changed from the older to the newer. */
function InstructionCompareView({
  resourceId,
  entries,
  history,
}: {
  readonly resourceId: Resource.ResourceId;
  readonly entries: ReadonlyArray<Resource.InstructionVersion>;
  readonly history: {
    readonly error: unknown;
    readonly refetch: () => void;
    readonly isFetching: boolean;
    readonly isPending: boolean;
  };
}) {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const currentIndex = Math.max(
    entries.findIndex((entry) => entry.current),
    0,
  );
  const toVersion = search.to ?? entries[currentIndex]?.version;
  const fromVersion = search.from === "none" ? undefined : (search.from ?? entries[currentIndex + 1]?.version);
  const before = fromVersion === undefined ? undefined : entries.find((entry) => entry.version === fromVersion);
  const after = toVersion === undefined ? undefined : entries.find((entry) => entry.version === toVersion);
  const pickFrom = (value: string) =>
    void navigate({
      search: (prev) => ({ ...prev, from: value === "" ? "none" : Number(value) }),
    });
  const pickTo = (value: string) =>
    void navigate({
      search: (prev) => ({ ...prev, to: value === "" ? undefined : Number(value) }),
    });

  return (
    <div className="grid min-w-0 gap-4">
      <LoadAlert query={history} what="the history" />
      {history.isPending ? (
        <Loading />
      ) : (
        <InstructionDiff
          resourceId={resourceId}
          before={before}
          after={after}
          toolbar={
            <span className="-ml-2 flex min-w-0 items-center gap-1 text-xs">
              <SelectControl
                size="sm"
                className="w-auto max-w-full min-w-0 border-transparent bg-transparent text-xs shadow-none hover:bg-muted dark:bg-transparent dark:hover:bg-muted"
                aria-label="Older version"
                value={fromVersion === undefined ? "" : String(fromVersion)}
                onValueChange={pickFrom}
                options={[{ value: "", label: "(nothing)" }, ...entries.map(versionChoice)]}
              />
              <span className="text-muted-foreground">→</span>
              <SelectControl
                size="sm"
                className="w-auto max-w-full min-w-0 border-transparent bg-transparent text-xs shadow-none hover:bg-muted dark:bg-transparent dark:hover:bg-muted"
                aria-label="Newer version"
                value={toVersion === undefined ? "" : String(toVersion)}
                onValueChange={pickTo}
                options={entries.map(versionChoice)}
              />
            </span>
          }
        />
      )}
    </div>
  );
}
