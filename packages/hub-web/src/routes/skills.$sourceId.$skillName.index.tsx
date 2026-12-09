import * as Resource from "@agx-hub/domain/Resource";
import * as Skill from "@agx-hub/domain/Skill";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ReactNode } from "react";
import { Code, Eye, GitCompare, GitFork, Pencil, Trash2, Undo2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { CodeEditor, SkillDiff } from "#/components/lazy-code.tsx";
import { useChangesSource } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { FileTree } from "#/components/file-tree.tsx";
import { SkillFilesFrame } from "#/components/skill-files.tsx";
import { filled, formSchema, showOnField, submitHandler, useAppForm } from "#/components/form.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { skillLabel } from "#/components/skill-name.tsx";
import { UpstreamBanner, UpstreamComparison } from "#/components/skill-upstream.tsx";
import { UseSkillButton } from "#/components/use-skill.tsx";
import {
  CommitLabel,
  formatBytes,
  MarkdownView,
  OriginLabel,
  VersionNote,
  withoutFrontmatter,
} from "#/components/skills.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { SelectControl } from "#/components/choice.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "#/components/ui/table.tsx";
import { Tabs, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { useStoredChoice } from "#/lib/stored-choice.ts";
import { emptyFiles, filesOf } from "#/lib/skill-files.ts";
import type { FileState } from "#/lib/skill-files.ts";

const Tab = Schema.Literals(["files", "history", "compare", "upstream"]);
type Tab = typeof Tab.Type;
const decodeTab = Schema.decodeUnknownOption(Tab);

const SkillDialogs = Schema.Struct({
  /** The fork dialog is open, for the version shown. */
  fork: Schema.optional(Schema.Literal("skill")),
  /** The confirmation of rolling back to this version is open. */
  rollback: Schema.optional(Skill.CommitSha),
  /** The confirmation of deleting the skill is open. */
  delete: Schema.optional(Schema.Literal("skill")),
});

const SkillSearch = Schema.Struct({
  tab: Schema.optional(Tab),
  /** The file shown, by its path in the skill; `SKILL.md` when absent. */
  file: Schema.optional(Schema.String),
  /** The version shown on the files tab; the served one when absent. */
  commit: Schema.optional(Skill.CommitSha),
  /** The versions compared: older and newer. */
  from: Schema.optional(Skill.CommitSha),
  to: Schema.optional(Skill.CommitSha),
  ...SkillDialogs.fields,
});

export const Route = createFileRoute("/skills/$sourceId/$skillName/")({
  head: ({ params }) => ({ meta: [{ title: pageTitle(skillLabel(params.skillName)) }] }),
  validateSearch: Schema.toStandardSchemaV1(SkillSearch),
  component: SkillViewer,
});

const isString = Schema.is(Schema.String);
const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Json));

/** A frontmatter value that is not a string, as JSON. */
const jsonText = (value: Schema.Json): string => Option.getOrElse(encodeJson(value), () => "");

function SkillViewer() {
  const params = Route.useParams();
  // SAFETY: the router only matches this route with a source ID in the path; the server checks it.
  const sourceId = params.sourceId as Skill.SkillSourceId;
  const skillName = params.skillName;
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const dialogs = useSearchDialogs(SkillDialogs);
  const changes = useChangesSource();
  const queryClient = useQueryClient();
  const tab = search.tab ?? "files";

  const source = useQuery(Api.skillSource(sourceId));
  const manages = source.data !== undefined && changes(source.data.source.ownerId);
  const contents = useQuery(Api.skillContents(sourceId, skillName, search.commit));
  const history = useQuery(Api.skillHistory(sourceId, skillName));
  const upstream = useQuery(Api.skillUpstream(sourceId, skillName));

  const local = source.data?.source.kind === "local";
  const version = contents.data?.version;
  const served = history.data?.entries.find((entry) => entry.locked);
  const setTab = (next: Tab) =>
    void navigate({ search: (prev) => ({ ...prev, tab: next === "files" ? undefined : next }) });

  return (
    <>
      <PageHeader
        title={skillLabel(skillName)}
        crumbs={[
          { label: "Skills", link: { to: "/skills" } },
          { label: sourceId, link: { to: "/skills/$sourceId", params: { sourceId } } },
        ]}
      >
        <div className="flex flex-wrap gap-2">
          {version === undefined ? null : (
            <UseSkillButton sourceId={sourceId} skillName={skillName} description={version.description} />
          )}
          <Button variant="outline" disabled={version === undefined} onClick={() => dialogs.open({ fork: "skill" })}>
            <GitFork />
            Fork
          </Button>
          {manages && local ? (
            <Button
              nativeButton={false}
              render={<Link to="/skills/$sourceId/$skillName/edit" params={{ sourceId, skillName }} />}
            >
              <Pencil />
              Edit
            </Button>
          ) : null}
          {manages && local ? (
            <Button variant="ghost" onClick={() => dialogs.open({ delete: "skill" })}>
              <Trash2 />
              Delete
            </Button>
          ) : null}
        </div>
      </PageHeader>
      <ConfirmDialog
        value={manages && local && search.delete === "skill" ? skillName : undefined}
        onClose={dialogs.close}
        title={(name) => `Delete ${skillLabel(name)}?`}
        description={() =>
          "agx hub saves a new version of the source without it, and the history keeps the old ones; resources that serve it stop working."
        }
        confirmLabel="Delete skill"
        pendingLabel="Deleting…"
        errorTitle={(name) => `Could not delete ${skillLabel(name)}`}
        onConfirm={(name) => Api.run((api) => api.skills.deleteSkill({ params: { sourceId, skillName: name } }))}
        // Away first: refreshing the skill while its page is open would show it missing.
        onDone={() =>
          void navigate({ to: "/skills/$sourceId", params: { sourceId }, replace: true }).then(() =>
            Promise.all([
              queryClient.invalidateQueries({ queryKey: Api.keys.skillSource(sourceId) }),
              queryClient.invalidateQueries({ queryKey: Api.keys.skillSources }),
              queryClient.invalidateQueries({ queryKey: Api.keys.resources }),
            ]),
          )
        }
      />
      <div className="grid min-w-0 gap-4">
        {version?.origin === null || version === undefined ? null : <OriginLabel origin={version.origin} />}
        <UpstreamBanner status={upstream.data}>
          {tab === "upstream" ? null : (
            <Button className="mt-2" size="sm" variant="outline" onClick={() => setTab("upstream")}>
              <GitCompare />
              Review upstream changes
            </Button>
          )}
        </UpstreamBanner>
        <Tabs value={tab} onValueChange={(value) => setTab(Option.getOrElse(decodeTab(value), () => "files" as const))}>
          <TabsList>
            <TabsTrigger value="files">Files</TabsTrigger>
            <TabsTrigger value="history">History</TabsTrigger>
            <TabsTrigger value="compare">Compare</TabsTrigger>
            {upstream.data === null || upstream.data === undefined ? null : (
              <TabsTrigger value="upstream">Upstream</TabsTrigger>
            )}
          </TabsList>
        </Tabs>
        <LoadAlert query={contents} what="the skill" />
        {tab === "files" ? (
          contents.isPending ? (
            <Loading />
          ) : contents.data === undefined ? null : (
            <FilesView contents={contents.data} served={served?.commit} />
          )
        ) : null}
        {tab === "history" ? <HistoryView sourceId={sourceId} skillName={skillName} local={local} /> : null}
        {tab === "compare" ? <CompareView sourceId={sourceId} skillName={skillName} /> : null}
        {tab === "upstream" && upstream.data !== null && upstream.data !== undefined ? (
          contents.data === undefined ? (
            <Loading />
          ) : (
            <UpstreamComparison status={upstream.data} fork={filesOf(contents.data)} />
          )
        ) : null}
      </div>
      <RouteDialog value={search.fork} onClose={dialogs.close} className="sm:max-w-lg">
        {() =>
          version === undefined ? null : <ForkSkill sourceId={sourceId} skillName={skillName} commit={version.commit} />
        }
      </RouteDialog>
    </>
  );
}

/** A version's files: the tree, and the file picked in it. */
function FilesView({
  contents,
  served,
}: {
  readonly contents: Skill.SkillContents;
  readonly served: Skill.CommitSha | undefined;
}) {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const files = filesOf(contents);
  const selected = search.file !== undefined && files.has(search.file) ? search.file : "SKILL.md";
  const [markdownMode, setMarkdownMode] = useStoredChoice("agx-hub:markdown-mode", markdownModes, "rendered");
  const setSelected = (path: string) =>
    void navigate({ search: (prev) => ({ ...prev, file: path === "SKILL.md" ? undefined : path }) });
  const file = files.get(selected);
  const paths = contents.files.map((entry) => entry.path);
  return (
    <div className="grid min-w-0 gap-4">
      {search.commit !== undefined && search.commit !== served ? (
        <p className="text-sm text-muted-foreground">
          Showing version <CommitLabel commit={contents.version.commit} />, not the one served.{" "}
          <button
            type="button"
            className="cursor-pointer underline underline-offset-2"
            onClick={() => void navigate({ search: (prev) => ({ ...prev, commit: undefined }) })}
          >
            Show the served version
          </button>
        </p>
      ) : null}
      <SkillFilesFrame
        tree={<FileTree paths={paths} selected={selected} onSelect={setSelected} fill className="min-h-0 p-1" />}
        fileHeader={
          <>
            <span className="min-w-0 truncate font-mono text-xs">{selected}</span>
            {file === undefined ? null : (
              <span className="shrink-0 text-xs text-muted-foreground">
                {formatBytes(file.size)}
                {file.executable ? " · executable" : ""}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {file !== undefined && file.text !== null && file.path.endsWith(".md") ? (
                <MarkdownModeToggle mode={markdownMode} onChange={setMarkdownMode} />
              ) : null}
              <Badge variant="outline">
                <CommitLabel commit={contents.version.commit} />
              </Badge>
            </span>
          </>
        }
      >
        {file === undefined ? (
          <div />
        ) : (
          <FilePreview
            file={file}
            frontmatter={contents.frontmatter}
            paths={paths}
            onOpen={setSelected}
            source={markdownMode === "source"}
          />
        )}
      </SkillFilesFrame>
    </div>
  );
}

/** How Markdown files show, for the whole app: rendered or as their source. */
const markdownModes = ["rendered", "source"] as const;
type MarkdownMode = (typeof markdownModes)[number];

function MarkdownModeToggle({
  mode,
  onChange,
}: {
  readonly mode: MarkdownMode;
  readonly onChange: (mode: MarkdownMode) => void;
}) {
  return (
    <ToggleGroup
      size="sm"
      variant="outline"
      spacing={0}
      aria-label="Show Markdown"
      value={[mode]}
      onValueChange={(next: Array<string>) => {
        const picked = markdownModes.find((candidate) => candidate === next[0]);
        if (picked !== undefined) {
          onChange(picked);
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
  );
}

/** What a file shows as, scrolling within the frame. */
const scrolled = (content: ReactNode) => <div className="min-h-0 min-w-0 overflow-auto p-4">{content}</div>;

/**
 * A file as read: `SKILL.md` as its frontmatter and Markdown, other Markdown rendered, code highlighted; Markdown as
 * its source too when `source`.
 */
function FilePreview({
  file,
  frontmatter,
  paths,
  onOpen,
  source,
}: {
  readonly file: FileState;
  readonly frontmatter: Skill.SkillContents["frontmatter"];
  readonly paths: ReadonlyArray<string>;
  readonly onOpen: (path: string) => void;
  readonly source: boolean;
}) {
  if (file.text === null) {
    return scrolled(<p className="text-sm text-muted-foreground">Binary file, {formatBytes(file.size)}.</p>);
  }
  if (!(file.path.endsWith(".md") && !source)) {
    return (
      <CodeEditor
        key={file.path}
        path={file.path}
        value={file.text}
        readOnly
        className="h-full rounded-none border-0"
      />
    );
  }
  if (file.path === "SKILL.md") {
    return scrolled(<SkillMdView text={file.text} frontmatter={frontmatter} paths={paths} onOpen={onOpen} />);
  }
  return scrolled(<MarkdownView markdown={file.text} files={paths} onOpen={onOpen} />);
}

function SkillMdView({
  text,
  frontmatter,
  paths,
  onOpen,
}: {
  readonly text: string;
  readonly frontmatter: Skill.SkillContents["frontmatter"];
  readonly paths: ReadonlyArray<string>;
  readonly onOpen: (path: string) => void;
}) {
  const fields = Object.entries(frontmatter);
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
      {fields.length === 0 ? null : (
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1 rounded-lg border p-3 text-sm">
          {fields.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="font-mono text-xs text-muted-foreground">{key}</dt>
              <dd className="min-w-0 wrap-break-word whitespace-pre-wrap">
                {isString(value) ? value : jsonText(value)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <MarkdownView markdown={withoutFrontmatter(text)} files={paths} onOpen={onOpen} />
    </div>
  );
}

/** The skill's versions: who made each, when and why, to view, compare or roll back to. */
function HistoryView({
  sourceId,
  skillName,
  local,
}: {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: string;
  readonly local: boolean;
}) {
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  const dialogs = useSearchDialogs(SkillDialogs);
  const changes = useChangesSource();
  const source = useQuery(Api.skillSource(sourceId));
  const manages = source.data !== undefined && changes(source.data.source.ownerId);
  const history = useQuery(Api.skillHistory(sourceId, skillName));
  const rollback = (commit: Skill.CommitSha) =>
    local
      ? Api.run((api) => api.skills.restore({ params: { sourceId, skillName }, payload: { commit } })).then(
          () => undefined,
        )
      : Api.run((api) => api.skills.rollback({ params: { sourceId }, payload: { commit } })).then(() => undefined);
  const entries = history.data?.entries ?? [];
  return (
    <div className="grid gap-3">
      <LoadAlert query={history} what="the history" />
      <ConfirmDialog
        value={manages ? entries.find((entry) => entry.commit === search.rollback && !entry.locked) : undefined}
        onClose={dialogs.close}
        destructive={false}
        title={(entry) => `Roll ${skillLabel(skillName)} back to ${entry.commit.slice(0, 12)}?`}
        description={(entry) =>
          local
            ? `agx hub saves a new version of ${skillLabel(skillName)} equal to ${entry.commit.slice(0, 12)}; the history keeps every version.`
            : `The whole source ${sourceId} is locked to this commit, so its other skills move with it.`
        }
        confirmLabel="Roll back"
        pendingLabel="Rolling back…"
        errorTitle={() => "Could not roll back"}
        onConfirm={(entry) => rollback(entry.commit)}
        invalidates={[Api.keys.skillSources]}
      />
      {history.isPending ? <Loading /> : null}
      <Card className="py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Version</TableHead>
              <TableHead>{local ? "Change" : "Commit from"}</TableHead>
              <TableHead>When</TableHead>
              <TableHead className="w-0 pr-4" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map((entry, index) => {
              const previous = entries[index + 1];
              return (
                <TableRow key={entry.commit}>
                  <TableCell className="pl-4">
                    <CommitLabel commit={entry.commit} />
                    {entry.locked ? (
                      <Badge className="ml-2" variant="default">
                        served
                      </Badge>
                    ) : null}
                    {entry.origin === null ? null : (
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        upstream <CommitLabel commit={entry.origin.commit} />
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <VersionNote author={entry.author} message={entry.message} resolvedRef={entry.resolvedRef} />
                  </TableCell>
                  <TableCell className="text-xs">{formatDate(entry.at)}</TableCell>
                  <TableCell className="pr-4">
                    <div className="flex justify-end gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          void navigate({ search: (prev) => ({ ...prev, tab: undefined, commit: entry.commit }) })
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
                              search: (prev) => ({ ...prev, tab: "compare", from: previous.commit, to: entry.commit }),
                            })
                          }
                        >
                          <GitCompare />
                          Changes
                        </Button>
                      )}
                      {manages && !entry.locked ? (
                        <Button size="sm" variant="outline" onClick={() => dialogs.open({ rollback: entry.commit })}>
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

const versionChoice = (entry: Skill.SkillHistoryEntry) => ({
  value: entry.commit,
  label: `${entry.commit.slice(0, 12)} · ${entry.message ?? entry.resolvedRef}`,
  detail: formatDate(entry.at),
});

/** Two versions side by side: what changed from the older to the newer. */
function CompareView({ sourceId, skillName }: { readonly sourceId: Skill.SkillSourceId; readonly skillName: string }) {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const history = useQuery(Api.skillHistory(sourceId, skillName));
  const entries = history.data?.entries ?? [];
  const servedIndex = Math.max(
    entries.findIndex((entry) => entry.locked),
    0,
  );
  const to = search.to ?? entries[servedIndex]?.commit;
  const from = search.from ?? entries[servedIndex + 1]?.commit;
  const before = useQuery({ ...Api.skillContents(sourceId, skillName, from), enabled: from !== undefined });
  const after = useQuery({ ...Api.skillContents(sourceId, skillName, to), enabled: to !== undefined });
  const pick = (side: "from" | "to") => (value: string) =>
    void navigate({ search: (prev) => ({ ...prev, [side]: value === "" ? undefined : Skill.CommitSha.make(value) }) });
  return (
    <div className="grid min-w-0 gap-4">
      <LoadAlert query={history} what="the history" />
      <LoadAlert query={before} what="the older version" />
      <LoadAlert query={after} what="the newer version" />
      {(from !== undefined && before.isPending) || after.isPending ? (
        <Loading />
      ) : (
        <SkillDiff
          before={from === undefined || before.data === undefined ? emptyFiles : filesOf(before.data)}
          after={after.data === undefined ? emptyFiles : filesOf(after.data)}
          empty="The two versions have the same files."
          toolbar={
            <span className="-ml-2 flex min-w-0 items-center gap-1 text-xs">
              <SelectControl
                size="sm"
                className="w-auto max-w-full min-w-0 border-transparent bg-transparent text-xs shadow-none hover:bg-muted dark:bg-transparent dark:hover:bg-muted"
                aria-label="Older version"
                value={from ?? ""}
                onValueChange={pick("from")}
                options={[{ value: "", label: "(nothing)" }, ...entries.map(versionChoice)]}
              />
              <span className="text-muted-foreground">→</span>
              <SelectControl
                size="sm"
                className="w-auto max-w-full min-w-0 border-transparent bg-transparent text-xs shadow-none hover:bg-muted dark:bg-transparent dark:hover:bg-muted"
                aria-label="Newer version"
                value={to ?? ""}
                onValueChange={pick("to")}
                options={entries.map(versionChoice)}
              />
            </span>
          }
        />
      )}
    </div>
  );
}

const NEW_SOURCE = "+new";

const isSlug = Schema.is(Skill.SkillSourceId);
const isSkillName = Schema.is(Resource.SkillName);

const ForkForm = formSchema(
  {
    target: Schema.String,
    newId: Schema.String,
    newName: Schema.String,
    name: Schema.String,
    createResource: Schema.Boolean,
  },
  (value) => [
    [["target"], filled(value.target), "Pick a local source"],
    [
      ["newId"],
      value.target !== NEW_SOURCE || isSlug(value.newId),
      "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit",
    ],
    [["newName"], value.target !== NEW_SOURCE || filled(value.newName), "Give it a name"],
    [["name"], isSkillName(value.name), "Use lowercase letters and digits in words joined by single hyphens"],
  ],
);

const forkFields = { SkillExists: "name", SkillSourceIdTaken: "newId" } as const;

/** Copies the version shown into a local source, remembering its origin; its form waits for the sources it may go to. */
function ForkSkill({
  sourceId,
  skillName,
  commit,
}: {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: string;
  readonly commit: Skill.CommitSha;
}) {
  const sources = useQuery(Api.skillSources);
  if (sources.data === undefined) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Fork {skillLabel(skillName)}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          {sources.isPending ? <Loading /> : <LoadAlert query={sources} what="the skill sources" />}
        </DialogBody>
      </>
    );
  }
  return <ForkFields sourceId={sourceId} skillName={skillName} commit={commit} sources={sources.data} />;
}

function ForkFields({
  sourceId,
  skillName,
  commit,
  sources,
}: {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: string;
  readonly commit: Skill.CommitSha;
  readonly sources: ReadonlyArray<Skill.SkillSource>;
}) {
  const navigate = useNavigate();
  const changes = useChangesSource();
  const locals = sources.filter((source) => source.kind === "local" && changes(source.ownerId));
  const takenSources = new Set(sources.map((source) => source.id));
  const fork = useMutation({
    meta: {
      error: { title: "Could not fork the skill", fields: forkFields },
      invalidates: [Api.keys.skillSources, Api.keys.resources],
    },
    mutationFn: (value: typeof ForkForm.Type) =>
      Api.run((api) =>
        api.skills.fork({
          params: { sourceId, skillName },
          payload: {
            commit,
            name: value.name.trim(),
            createResource: value.createResource,
            target:
              value.target === NEW_SOURCE
                ? Skill.LocalTarget.cases.New.make({
                    id: Skill.SkillSourceId.make(value.newId.trim()),
                    name: value.newName.trim(),
                  })
                : Skill.LocalTarget.cases.Existing.make({ sourceId: Skill.SkillSourceId.make(value.target) }),
          },
        }),
      ),
    onSuccess: (forked) =>
      navigate({
        to: "/skills/$sourceId/$skillName",
        params: { sourceId: forked.sourceId, skillName: forked.skillName },
        replace: true,
      }),
  });
  const form = useAppForm({
    defaultValues: {
      target: locals[0]?.id ?? NEW_SOURCE,
      newId: "my-skills",
      newName: "My skills",
      name: skillName,
      createResource: false,
    },
    validators: { onChange: ForkForm },
    onSubmit: ({ value, formApi }) => fork.mutateAsync(value).then(() => undefined, showOnField(formApi, forkFields)),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>Fork {skillLabel(skillName)}</DialogTitle>
        <DialogDescription>
          Copies version <CommitLabel commit={commit} /> into a local source to edit it. The fork remembers where it
          came from and shows when upstream changes.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="target">
          {(field) => (
            <field.SelectField
              label="Into"
              options={[
                ...locals.map((source) => ({ value: source.id, label: source.name, detail: source.id })),
                { value: NEW_SOURCE, label: "A new local source…" },
              ]}
            />
          )}
        </form.AppField>
        <form.Subscribe selector={(state) => state.values.target}>
          {(target) =>
            target === NEW_SOURCE ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <form.AppField name="newName">{(field) => <field.TextField label="Source name" />}</form.AppField>
                <form.Subscribe selector={(state) => state.values.newName}>
                  {(newName) => (
                    <form.AppField name="newId">
                      {(field) => <field.SlugField label="Source ID" from={newName} taken={takenSources} />}
                    </form.AppField>
                  )}
                </form.Subscribe>
              </div>
            ) : null
          }
        </form.Subscribe>
        <form.AppField name="name">
          {(field) => (
            <field.TextField
              label="Skill name"
              inputClassName="font-mono"
              description="Another name rewrites the name in SKILL.md; two served skills of one name serve only the first."
              transform={(value) => value.trim()}
            />
          )}
        </form.AppField>
        <form.AppField name="createResource">
          {(field) => <field.SwitchField label="Create a skill resource for the fork (unless its ID is taken)" />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Forking…">Fork</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
