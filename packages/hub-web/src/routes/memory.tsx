import * as Memory from "@agx-hub/domain/Memory";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Client from "@agx-hub/domain/Client";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Selection from "@agx-hub/domain/Selection";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Brain, History, Pin, Plus, SearchX, Trash2, Undo2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as Memories from "#/api/Memories.ts";
import * as Resources from "#/api/Resources.ts";
import { runtime } from "#/api/runtime.ts";
import { ComboboxControl } from "#/components/choice.tsx";
import { useManages } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { requestOf } from "#/components/context-picker.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton, rowClass, rowLink, SearchBox, TruncatedText } from "#/components/list.tsx";
import { MemoryEditor, scopeOptions, typeOptions } from "#/components/memory-form.tsx";
import { MultiFilter } from "#/components/multi-filter.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { MarkdownView } from "#/components/skills.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardContent } from "#/components/ui/card.tsx";
import { DialogBody, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { cn } from "cn";

const MemoryDialogs = Schema.Struct({
  /** The new-memory dialog is open. */
  new: Schema.optional(Schema.Literal("memory")),
  /** The memory being edited, whose history is shown, or whose deletion is asked for. */
  edit: Schema.optional(Memory.MemoryId),
  history: Schema.optional(Memory.MemoryId),
  delete: Schema.optional(Memory.MemoryId),
  /** The confirmation of undoing this batch is open. */
  undo: Schema.optional(Memory.BatchId),
});

const MemoryTab = Schema.Literals(["memories", "changes", "catalog"]);
const decodeTab = Schema.decodeUnknownOption(MemoryTab);

const MemorySearch = Schema.Struct({
  ...MemoryDialogs.fields,
  tab: Schema.optional(MemoryTab),
  /** What the list shows. */
  q: Schema.optional(Schema.String),
  scope: Schema.optional(Schema.Array(Memory.Scope)),
  type: Schema.optional(Schema.Array(Memory.Type)),
  /** Where the catalog is shown for. */
  client: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  remote: Schema.optional(Schema.String),
});
type MemorySearch = typeof MemorySearch.Type;

export const Route = createFileRoute("/memory")({
  head: () => ({ meta: [{ title: pageTitle("Memory") }] }),
  validateSearch: Schema.toStandardSchemaV1(MemorySearch),
  component: MemoryPage,
});

const isScope = Schema.is(Memory.Scope);
const isType = Schema.is(Memory.Type);

/** What names the clients and contexts of places. */
interface Names {
  readonly clients: ReadonlyArray<Client.Client>;
  readonly contexts: ReadonlyArray<NamedContext.NamedContext>;
}

function useNames(): Names {
  const clients = useQuery(Api.clients);
  const contexts = useQuery(Api.contexts);
  return { clients: clients.data ?? [], contexts: contexts.data ?? [] };
}

/** Where a memory applies, in words. */
const placeText = (place: Memory.Place, { clients, contexts }: Names): string => {
  const nameOf = (clientId: string) => clients.find((client) => client.id === clientId)?.name ?? "a client";
  return Memory.Place.match(place, {
    Global: () => "Everywhere",
    Machine: ({ clientId }) => nameOf(clientId),
    Context: ({ contextId }) => contexts.find(({ id }) => id === contextId)?.name ?? contextId,
    Repo: ({ gitRemote }) => gitRemote,
    Project: ({ clientId, path }) => `${path} on ${nameOf(clientId)}`,
  });
};

const sourceText = (source: Memory.Source): string =>
  source.clientName === null ? "you" : `${source.harness ?? "an agent"} on ${source.clientName}`;

function MemoryPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const dialogs = useSearchDialogs(MemoryDialogs);
  const manages = useManages();
  const resources = useQuery(Api.resources);
  const memories = useQuery(Api.memories);
  const batches = useQuery(Api.memoryBatches);
  const all = memories.data ?? [];
  const memorySwitch = resources.data?.find((resource) => Resource.ResourceSpec.guards.Memory(resource.spec));
  const patch = (next: Partial<MemorySearch>) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });
  const byId = (id: string | undefined) => all.find((memory) => memory.id === id);

  return (
    <>
      <PageHeader
        title="Memory"
        description="What your agents learn and keep between sessions, on every harness and client. Only you see yours."
      >
        <Button onClick={() => dialogs.open({ new: "memory" })}>
          <Plus />
          New memory
        </Button>
      </PageHeader>
      <LoadAlert query={resources} what="whether memory is on" className="mb-4" />
      {resources.data === undefined ? null : memorySwitch === undefined ? (
        <SetUp manages={manages} />
      ) : (
        <SwitchState resource={memorySwitch} />
      )}
      <Tabs
        value={search.tab ?? "memories"}
        onValueChange={(value) => {
          const next = Option.getOrElse(decodeTab(value), () => "memories" as const);
          patch({ tab: next === "memories" ? undefined : next });
        }}
      >
        <TabsList className="mb-4">
          <TabsTrigger value="memories" className="px-3">
            Memories
          </TabsTrigger>
          <TabsTrigger value="changes" className="px-3">
            Changes
          </TabsTrigger>
          <TabsTrigger value="catalog" className="px-3">
            What agents see
          </TabsTrigger>
        </TabsList>
        <TabsContent value="memories">
          <MemoryList
            search={search}
            onSearch={patch}
            onNew={() => dialogs.open({ new: "memory" })}
            onEdit={(memory) => dialogs.open({ edit: memory.id })}
            onHistory={(memory) => dialogs.open({ history: memory.id })}
            onDelete={(memory) => dialogs.open({ delete: memory.id })}
          />
        </TabsContent>
        <TabsContent value="changes">
          <Changes onUndo={(batch) => dialogs.open({ undo: batch.id })} />
        </TabsContent>
        <TabsContent value="catalog">
          <CatalogView search={search} onSearch={patch} />
        </TabsContent>
      </Tabs>
      <RouteDialog value={dialogs.value.new} onClose={dialogs.close} className="sm:max-w-2xl">
        {() => <MemoryEditor memory={undefined} onSaved={dialogs.close} />}
      </RouteDialog>
      <RouteDialog value={dialogs.value.edit} onClose={dialogs.close} className="sm:max-w-2xl">
        {(id) => {
          const memory = byId(id);
          return memory === undefined ? (
            <>
              <DialogHeader>
                <DialogTitle>Edit memory</DialogTitle>
              </DialogHeader>
              <DialogBody>
                {memories.isPending ? (
                  <Loading />
                ) : (
                  <ErrorAlert error={new Memory.MemoryNotFound({ memoryId: id })} title="Could not open the memory" />
                )}
              </DialogBody>
            </>
          ) : (
            <MemoryEditor key={memory.version} memory={memory} onSaved={dialogs.close} />
          );
        }}
      </RouteDialog>
      <RouteDialog value={dialogs.value.history} onClose={dialogs.close} className="sm:max-w-2xl">
        {(id) => <Versions memoryId={id} />}
      </RouteDialog>
      <ConfirmDialog
        value={byId(dialogs.value.delete)}
        onClose={dialogs.close}
        title={(memory) => `Delete ${memory.name}?`}
        description={() => "Agents no longer get it. You can undo this on the Changes tab for a while."}
        confirmLabel="Delete memory"
        pendingLabel="Deleting…"
        errorTitle={(memory) => `Could not delete ${memory.name}`}
        onConfirm={(memory) => runtime.runPromise(Memories.remove(memory))}
        invalidates={[Api.keys.memories]}
      />
      <ConfirmDialog
        value={batches.data?.find((batch) => batch.id === dialogs.value.undo)}
        onClose={dialogs.close}
        title={(batch) => `Undo “${batch.message}”?`}
        description={(batch) => {
          const kept = batch.changes.filter((change) => !change.undoable).map((change) => change.name);
          return kept.length === 0
            ? "Its memories go back to how they were before it."
            : `Its memories go back to how they were before it, except those changed since: ${kept.join(", ")}.`;
        }}
        confirmLabel="Undo"
        pendingLabel="Undoing…"
        errorTitle={() => "Could not undo the changes"}
        destructive={false}
        onConfirm={(batch) => runtime.runPromise(Memories.undo(batch.id))}
        invalidates={[Api.keys.memories]}
      />
    </>
  );
}

const switchChanges = [Api.keys.resources, Api.keys.rules, Api.keys.selection];

/** No memory resource yet: agents have no memory anywhere. */
function SetUp({ manages }: { readonly manages: boolean }) {
  const setUp = useMutation({
    mutationFn: () => runtime.runPromise(Memories.setUp()),
    meta: { error: { title: "Could not turn memory on" }, invalidates: switchChanges },
  });
  return (
    <Alert className="mb-4">
      <Brain />
      <AlertTitle>Memory is off</AlertTitle>
      <AlertDescription>
        <p>
          {manages
            ? "Turn it on to let your agents read and save memories. Turn off the memory of your harnesses, so there is only one."
            : "An owner or admin sets memory up first; then you turn it on for yourself."}
        </p>
        {manages ? (
          <Button size="sm" className="mt-2" disabled={setUp.isPending} onClick={() => setUp.mutate()}>
            {setUp.isPending ? "Turning on…" : "Turn on for me"}
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/** Whether memory is on for the user without a client or place; rules may still say otherwise somewhere. */
function SwitchState({ resource }: { readonly resource: Resource.Resource }) {
  const selection = useQuery(Api.selection(requestOf({}, [])));
  const turnOn = useMutation({
    mutationFn: () => runtime.runPromise(Resources.turnOnForMe(resource)),
    meta: { error: { title: "Could not turn memory on" }, invalidates: switchChanges },
  });
  const where = (
    <Link
      to="/catalog/$resourceId"
      params={{ resourceId: resource.id }}
      search={{ tab: "sharing" }}
      className={cn(buttonVariants({ size: "sm", variant: "outline" }))}
    >
      Where it is on
    </Link>
  );
  if (selection.data === undefined) {
    return null;
  }
  return selection.data.selected.some((entry) => entry.resource.id === resource.id) ? (
    <div className="mb-4 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
      <span>On for you, except where a rule turns it off.</span>
      {where}
    </div>
  ) : (
    <Alert className="mb-4">
      <Brain />
      <AlertTitle>Memory is off for you, except where a rule turns it on</AlertTitle>
      <AlertDescription>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
            {turnOn.isPending ? "Turning on…" : "Turn on everywhere"}
          </Button>
          {where}
        </div>
      </AlertDescription>
    </Alert>
  );
}

function MemoryList({
  search,
  onSearch,
  onNew,
  onEdit,
  onHistory,
  onDelete,
}: {
  readonly search: MemorySearch;
  readonly onSearch: (patch: Partial<MemorySearch>) => void;
  readonly onNew: () => void;
  readonly onEdit: (memory: Memory.Memory) => void;
  readonly onHistory: (memory: Memory.Memory) => void;
  readonly onDelete: (memory: Memory.Memory) => void;
}) {
  const memories = useQuery(Api.memories);
  const names = useNames();
  const all = memories.data ?? [];
  const needle = (search.q ?? "").trim().toLowerCase();
  const scopes = search.scope ?? [];
  const types = search.type ?? [];
  const found = all.filter(
    (memory) =>
      (scopes.length === 0 || scopes.includes(Memory.scopeOf(memory.place))) &&
      (types.length === 0 || types.includes(memory.type)) &&
      (needle === "" ||
        [memory.name, memory.description, memory.body, memory.origin ?? "", placeText(memory.place, names)].some(
          (text) => text.toLowerCase().includes(needle),
        )),
  );

  if (memories.isPending) {
    return <ListSkeleton />;
  }
  if (memories.isError) {
    return <LoadAlert query={memories} what="your memories" />;
  }
  if (all.length === 0) {
    return (
      <EmptyState
        icon={Brain}
        title="No memories yet"
        description="Agents save what later sessions should know; ask one to remember something, or write it down yourself."
      >
        <Button variant="outline" onClick={onNew}>
          <Plus />
          New memory
        </Button>
      </EmptyState>
    );
  }
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchBox
          value={search.q ?? ""}
          onChange={(q) => onSearch({ q: q === "" ? undefined : q })}
          placeholder="Search memories"
        />
        <MultiFilter
          label="Scope"
          options={scopeOptions}
          value={scopes}
          onChange={(value) => onSearch({ scope: value.length === 0 ? undefined : value.filter(isScope) })}
        />
        <MultiFilter
          label="Type"
          options={typeOptions}
          value={types}
          onChange={(value) => onSearch({ type: value.length === 0 ? undefined : value.filter(isType) })}
        />
      </div>
      {found.length === 0 ? (
        <EmptyState icon={SearchX} title="No matching memories" description="Nothing matches this search.">
          <Button variant="outline" onClick={() => onSearch({ q: undefined, scope: undefined, type: undefined })}>
            Clear the search
          </Button>
        </EmptyState>
      ) : (
        <Card className="py-0">
          <div className="divide-y">
            {found.map((memory) => (
              <div key={memory.id} className={cn(rowClass, "flex items-start gap-3 px-4 py-3")}>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-row-link={rowLink["data-row-link"]}
                      className={cn("max-w-full truncate text-left font-medium", rowLink.className)}
                      onClick={() => onEdit(memory)}
                    >
                      {memory.name}
                    </button>
                    {memory.pinned ? <Pin className="size-3.5 text-muted-foreground" aria-label="Pinned" /> : null}
                    <Badge variant="secondary">
                      {typeOptions.find((option) => option.value === memory.type)?.label}
                    </Badge>
                    <Badge variant="outline" className="max-w-full font-normal">
                      <span className="truncate">{placeText(memory.place, names)}</span>
                    </Badge>
                  </div>
                  <TruncatedText text={memory.description} className="mt-1 text-sm" />
                  {memory.origin === null ? null : (
                    <TruncatedText
                      text={`Why: ${memory.origin}`}
                      className="mt-1 text-xs text-muted-foreground italic"
                    />
                  )}
                  <div className="mt-1 text-xs text-muted-foreground">
                    Changed {formatDate(memory.changedAt)} by {sourceText(memory.source)} ·{" "}
                    {memory.lastReadAt === null
                      ? "never read"
                      : `read ${memory.readCount} ${memory.readCount === 1 ? "time" : "times"}, last ${formatDate(memory.lastReadAt)}`}
                  </div>
                </div>
                <div className="flex shrink-0">
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`History of ${memory.name}`}
                    title="History"
                    onClick={() => onHistory(memory)}
                  >
                    <History />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Delete ${memory.name}`}
                    title="Delete"
                    onClick={() => onDelete(memory)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </>
  );
}

const actionText: Readonly<Record<Memory.Action, string>> = {
  created: "added",
  updated: "changed",
  merged: "merged",
  deleted: "deleted",
  restored: "restored",
};

/** The latest batches of changes, whoever made them. */
function Changes({ onUndo }: { readonly onUndo: (batch: Memory.Batch) => void }) {
  const batches = useQuery(Api.memoryBatches);
  if (batches.isPending) {
    return <ListSkeleton />;
  }
  if (batches.isError) {
    return <LoadAlert query={batches} what="the changes" />;
  }
  if (batches.data.length === 0) {
    return (
      <EmptyState icon={History} title="No changes yet" description="What you and your agents change shows up here." />
    );
  }
  return (
    <Card className="py-0">
      <div className="divide-y">
        {batches.data.map((batch) => (
          <div key={batch.id} className="flex items-start gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium wrap-break-word">{batch.message}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {DateTime.format(batch.createdAt, { dateStyle: "medium", timeStyle: "short" })} by{" "}
                {sourceText(batch.source)}
              </div>
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {batch.changes.map((change) => (
                  <li key={change.memoryId}>
                    <Badge variant="outline" className="font-normal">
                      {change.name} {actionText[change.action]}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={!batch.changes.some((change) => change.undoable)}
              onClick={() => onUndo(batch)}
            >
              <Undo2 />
              Undo
            </Button>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** The memory section of the server instructions, for a client and a place. */
function CatalogView({
  search,
  onSearch,
}: {
  readonly search: MemorySearch;
  readonly onSearch: (patch: Partial<MemorySearch>) => void;
}) {
  const clients = useQuery(Api.clients);
  const client = clients.data?.find((candidate) => candidate.id === search.client) ?? clients.data?.[0];
  if (clients.isPending) {
    return <Loading />;
  }
  if (clients.isError) {
    return <LoadAlert query={clients} what="your clients" />;
  }
  if (client === undefined) {
    return <EmptyState icon={Brain} title="No clients yet" description="Add a client to see what its agents get." />;
  }
  return (
    <div className="grid gap-4">
      <div className="grid gap-2 sm:grid-cols-3">
        <ComboboxControl
          aria-label="Client"
          value={client.id}
          onValueChange={(value) => onSearch({ client: value })}
          options={clients.data.map((candidate) => ({ value: candidate.id, label: candidate.name }))}
        />
        <Input
          aria-label="Directory"
          placeholder="Directory, e.g. /work/acme"
          className="font-mono"
          value={search.path ?? ""}
          onChange={(event) => onSearch({ path: event.target.value === "" ? undefined : event.target.value })}
        />
        <Input
          aria-label="Git remote"
          placeholder="Git remote, e.g. github.com/acme/api"
          className="font-mono"
          value={search.remote ?? ""}
          onChange={(event) => onSearch({ remote: event.target.value === "" ? undefined : event.target.value })}
        />
      </div>
      <CatalogText clientId={client.id} path={search.path} remote={search.remote} />
    </div>
  );
}

const trimmed = (value: string | undefined): string | undefined => {
  const text = value?.trim();
  return text === "" ? undefined : text;
};

function CatalogText({
  clientId,
  path,
  remote,
}: {
  readonly clientId: Client.ClientId;
  readonly path: string | undefined;
  readonly remote: string | undefined;
}) {
  const catalog = useQuery({
    ...Api.memoryCatalog({ clientId, context: Selection.contextOf(trimmed(path), trimmed(remote)) }),
    // Typing a path asks again with each letter; the last answer stays until the next is there.
    placeholderData: keepPreviousData,
  });
  if (catalog.data === undefined) {
    return catalog.isError ? <LoadAlert query={catalog} what="the catalog" /> : <Loading />;
  }
  return (
    <Card>
      <CardContent>
        <MarkdownView markdown={catalog.data.text} />
      </CardContent>
    </Card>
  );
}

/** A memory's versions, newest first, each of which may be made the current one again. */
function Versions({ memoryId }: { readonly memoryId: Memory.MemoryId }) {
  const versions = useQuery(Api.memoryVersions(memoryId));
  const names = useNames();
  const restore = useMutation({
    mutationFn: (version: number) => runtime.runPromise(Memories.restore(memoryId, version)),
    meta: { error: { title: "Could not restore the version" }, invalidates: [Api.keys.memories] },
  });
  const current = versions.data?.[0];
  return (
    <>
      <DialogHeader description="Every version agx hub still keeps. Restoring one saves it as a new version.">
        <DialogTitle>{current === undefined ? "History" : `History of ${current.name}`}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        {versions.isPending ? <Loading /> : null}
        <LoadAlert query={versions} what="the history" />
        {(versions.data ?? []).map((version) => (
          <div key={version.version} className="grid gap-2 rounded-lg border p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Version {version.version}</span>
              <span>
                {formatDate(version.createdAt)} by {sourceText(version.source)}
              </span>
              <Badge variant="outline" className="font-normal">
                {placeText(version.place, names)}
              </Badge>
              {version === current ? (
                <Badge variant="secondary" className="ml-auto">
                  Current
                </Badge>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-auto"
                  disabled={restore.isPending}
                  onClick={() => restore.mutate(version.version)}
                >
                  Restore
                </Button>
              )}
            </div>
            <div className="text-sm">
              <span className="font-medium">{version.name}</span>: {version.description}
            </div>
            <MarkdownView markdown={version.body} />
            {version.origin === null ? null : (
              <p className="text-xs whitespace-pre-wrap text-muted-foreground italic">Why: {version.origin}</p>
            )}
          </div>
        ))}
      </DialogBody>
    </>
  );
}
