import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Skill from "@agx-hub/domain/Skill";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useMemo, useState } from "react";
import { ChevronRight, PenLine, Plus, SearchX, Sparkles } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { SelectControl } from "#/components/choice.tsx";
import { useManages } from "#/components/config.tsx";
import { requestOf } from "#/components/context-picker.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { filled, formSchema, showOnField, useAppForm, submitHandler } from "#/components/form.tsx";
import { EmptyState, ListSkeleton, SearchBox, TruncatedText } from "#/components/list.tsx";
import { formatDate, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { SkillName, skillLabel } from "#/components/skill-name.tsx";
import { CredentialSearch, GitSourceFields, gitSourceFields, subpathOf } from "#/components/skill-source-fields.tsx";
import { CommitLabel, originLine, PolicyLabel, ProblemList, StatusBadge } from "#/components/skills.tsx";
import { hasTag, TagBadges, TagFilter } from "#/components/tags.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "#/components/ui/collapsible.tsx";
import { DialogBody, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { cn } from "#/lib/utils.ts";

const SkillsDialogs = Schema.Struct({
  /** The add-source dialog (a Git source) is open. */
  new: Schema.optional(Schema.Literal("source")),
});

const SkillsSearch = Schema.Struct({
  ...SkillsDialogs.fields,
  /** Over the add-source dialog: the new-credential dialog of its Credential field. */
  ...CredentialSearch.fields,
  /** What the skills are filtered by: text, a tag, and whether they are on for the signed-in user. */
  q: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
  state: Schema.optional(Schema.Literals(["on", "off"])),
});

export const Route = createFileRoute("/skills/")({
  head: () => ({ meta: [{ title: pageTitle("Skills") }] }),
  validateSearch: Schema.toStandardSchemaV1(SkillsSearch),
  component: SkillSources,
});

/** One skill of a source, with the catalog's resource for it (if any) and whether that is on for the user. */
interface SkillRow {
  readonly skill: Skill.SkillVersion;
  readonly resource: Resource.Resource | undefined;
  readonly on: boolean;
}

const skillMatches = (row: SkillRow, query: string): boolean => {
  // `$tdd` finds tdd: skills are shown, and invoked, with the dollar sign.
  const needle = query.trim().toLowerCase().replace(/^\$/, "");
  return (
    needle === "" ||
    [
      row.skill.name,
      row.skill.description,
      ...(row.resource === undefined ? [] : [row.resource.name, ...Resource.allTags(row.resource)]),
    ].some((text) => text.toLowerCase().includes(needle))
  );
};

function SkillSources() {
  const sources = useQuery(Api.skillSources);
  const resources = useQuery(Api.resources);
  // On or off as the user connects without a client or a project: what their harnesses get by default.
  const selection = useQuery(Api.selection(requestOf({}, [])));
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const dialogs = useSearchDialogs(SkillsDialogs);
  const close = dialogs.close;
  const setList = (patch: Partial<typeof SkillsSearch.Type>) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
  // Which sources are open is a glance at the page, not worth a URL; a filter opens every source it matches in.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const skillResources = (resources.data ?? []).filter((resource) => Resource.ResourceSpec.guards.Skill(resource.spec));
  const selected = new Set((selection.data?.selected ?? []).map((entry) => entry.resource.id));
  const resourceOf = (sourceId: string, skillName: string) =>
    skillResources.find(
      (resource) =>
        Resource.ResourceSpec.guards.Skill(resource.spec) &&
        resource.spec.sourceId === sourceId &&
        resource.spec.skillName === skillName,
    );
  const filtering = (search.q ?? "").trim() !== "" || search.tag !== undefined || search.state !== undefined;
  const groups = (sources.data ?? []).map((source) => {
    const rows: ReadonlyArray<SkillRow> = source.skills
      .map((skill) => {
        const resource = resourceOf(source.id, skill.name);
        return { skill, resource, on: resource !== undefined && selected.has(resource.id) };
      })
      .toSorted((a, b) => a.skill.name.localeCompare(b.skill.name));
    const shown = rows.filter(
      (row) =>
        skillMatches(row, search.q ?? "") &&
        (search.tag === undefined || (row.resource !== undefined && hasTag(row.resource, search.tag))) &&
        (search.state === undefined || row.on === (search.state === "on")),
    );
    return { source, rows, shown };
  });
  const visible = filtering ? groups.filter((group) => group.shown.length > 0) : groups;
  const isOpen = (id: string) => filtering || open.has(id);
  const toggle = (id: string, next: boolean) =>
    setOpen((current) => {
      const changed = new Set(current);
      if (next) {
        changed.add(id);
      } else {
        changed.delete(id);
      }
      return changed;
    });

  return (
    <>
      <PageHeader
        title="Skills"
        description="Instructions your harnesses load when a task needs them: imported from Git repositories, kept up to date, or written here."
      >
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => void navigate({ to: "/skills/new" })}>
            <PenLine />
            Write your own
          </Button>
          <Button onClick={() => dialogs.open({ new: "source" })}>
            <Plus />
            Import skills
          </Button>
        </div>
      </PageHeader>
      <LoadAlert query={sources} what="the skill sources" className="mb-4" />
      <LoadAlert query={resources} what="your catalog" className="mb-4" />
      <LoadAlert query={selection} what="what is on for you" className="mb-4" />
      {sources.isPending ? <ListSkeleton /> : null}
      {sources.data?.length === 0 ? (
        <EmptyState
          icon={Sparkles}
          title="No skill sources yet"
          description="Import skills from a Git repository, or write your own here."
        >
          <Button onClick={() => dialogs.open({ new: "source" })}>
            <Plus />
            Import skills
          </Button>
        </EmptyState>
      ) : null}
      {sources.data === undefined || sources.data.length === 0 ? null : (
        <>
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
            <SearchBox
              value={search.q ?? ""}
              onChange={(q) => setList({ q: q === "" ? undefined : q })}
              placeholder="Search skills"
            />
            <TagFilter resources={skillResources} value={search.tag} onChange={(tag) => setList({ tag })} />
            <SelectControl
              aria-label="On or off for you"
              className="sm:w-40"
              value={search.state ?? ""}
              onValueChange={(state) => setList({ state: state === "on" || state === "off" ? state : undefined })}
              options={[
                { value: "", label: "On and off" },
                { value: "on", label: "On for you" },
                { value: "off", label: "Off for you" },
              ]}
            />
            <span className="text-xs text-muted-foreground sm:ml-auto">
              {filtering
                ? `${groups.reduce((sum, group) => sum + group.shown.length, 0)} matching`
                : `${groups.reduce((sum, group) => sum + group.rows.length, 0)} skills in ${groups.length} sources`}
            </span>
          </div>
          {visible.length === 0 ? (
            <EmptyState
              icon={SearchX}
              title="No matching skills"
              description="No skill matches this search, tag and state."
            />
          ) : (
            <Card className="gap-0 divide-y py-0">
              {visible.map(({ source, rows, shown }) => (
                <Collapsible
                  key={source.id}
                  open={isOpen(source.id)}
                  onOpenChange={(next) => toggle(source.id, next)}
                  disabled={filtering}
                >
                  <SourceHeader source={source} rows={rows} shown={filtering ? shown.length : undefined} />
                  <CollapsibleContent>
                    <div className="divide-y border-t bg-muted/30 sm:grid sm:grid-cols-[minmax(0,max-content)_minmax(0,1fr)_auto] sm:gap-x-3">
                      {shown.length === 0 ? (
                        <p className="px-4 py-3 text-sm text-muted-foreground sm:col-span-3">No skills yet.</p>
                      ) : null}
                      {shown.map((row) => (
                        <SkillLine key={row.skill.name} sourceId={source.id} row={row} />
                      ))}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              ))}
            </Card>
          )}
        </>
      )}
      <RouteDialog value={search.new} onClose={close} className="sm:max-w-2xl">
        {() => <AddSource />}
      </RouteDialog>
    </>
  );
}

function SourceHeader({
  source,
  rows,
  shown,
}: {
  readonly source: Skill.SkillSource;
  readonly rows: ReadonlyArray<SkillRow>;
  /** How many skills match the filter, while one is set. */
  readonly shown: number | undefined;
}) {
  const on = rows.filter((row) => row.on).length;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5">
      <CollapsibleTrigger
        aria-label={`Show the skills of ${source.name}`}
        className="group/trigger flex cursor-pointer items-center rounded-sm p-0.5 text-muted-foreground hover:text-foreground data-disabled:cursor-default"
      >
        <ChevronRight className="size-4 transition-transform group-data-[panel-open]/trigger:rotate-90" />
      </CollapsibleTrigger>
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <Link
            to="/skills/$sourceId"
            params={{ sourceId: source.id }}
            className="max-w-full shrink-0 truncate font-medium hover:underline"
          >
            {source.name}
          </Link>
          <TruncatedText text={originLine(source)} className="grow basis-48 font-mono text-xs text-muted-foreground" />
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <PolicyLabel source={source} />
          <span>·</span>
          <CommitLabel commit={source.lockedCommit} />
          {source.kind === "local" ? null : (
            <>
              <span>·</span>
              <span>
                {source.lastCheckedAt === null ? "never checked" : `checked ${formatDate(source.lastCheckedAt)}`}
              </span>
            </>
          )}
        </div>
      </div>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <StatusBadge source={source} />
        <span className="tabular-nums">
          {shown === undefined ? "" : `${shown} of `}
          {rows.length} skill{rows.length === 1 ? "" : "s"} · {on} on
        </span>
      </div>
    </div>
  );
}

function SkillLine({ sourceId, row }: { readonly sourceId: Skill.SkillSourceId; readonly row: SkillRow }) {
  return (
    // A subgrid of the source's grid: the name column is as wide as the source's longest name (up to a cap), and the
    // description takes the rest.
    <div className="grid gap-x-3 gap-y-0.5 py-1.5 pr-3 pl-10 text-sm sm:col-span-3 sm:grid-cols-subgrid sm:items-center">
      <Link
        to="/skills/$sourceId/$skillName"
        params={{ sourceId, skillName: row.skill.name }}
        className="min-w-0 truncate text-[0.8125rem] hover:underline sm:max-w-72"
        title={skillLabel(row.skill.name)}
      >
        <SkillName name={row.skill.name} />
      </Link>
      <span className="flex min-w-0 items-center gap-2">
        <TruncatedText text={row.skill.description} className="flex-1 text-muted-foreground" />
        {row.resource === undefined ? null : (
          // agx hub's own tag of a skill names its source, which the group already says
          <TagBadges resource={row.resource} auto={false} limit={2} className="shrink-0 flex-nowrap max-md:hidden" />
        )}
      </span>
      <span className="flex items-center gap-2 sm:justify-end">
        {row.resource === undefined ? (
          <Badge variant="outline" className="font-normal text-muted-foreground">
            Not in catalog
          </Badge>
        ) : (
          <Link
            to="/catalog/$resourceId"
            params={{ resourceId: row.resource.id }}
            search={{}}
            className={cn(
              "rounded-4xl text-xs",
              row.on ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground",
            )}
            title="Who gets it: open it in the catalog"
          >
            <Badge variant={row.on ? "secondary" : "outline"} className="font-normal">
              {row.on ? "On" : "Off"}
            </Badge>
          </Link>
        )}
      </span>
    </div>
  );
}

const isSlug = Schema.is(Skill.SkillSourceId);
const isUrl = Schema.is(Skill.RepositoryUrl);
const isSubpath = Schema.is(Skill.Subpath);

/** A source ID from the repository's name: `skills` for `https://github.com/org/skills.git`. */
const suggestId = (url: string) =>
  (
    url
      .replace(/\/+$/, "")
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .pop() ?? ""
  )
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 63);

/**
 * Adding a source is two steps: describe it and preview what it holds (`describe`), then name it and import it
 * (`import`). The rules of the second step only apply once there is a preview.
 */
const SourceForm = formSchema(
  {
    step: Schema.Literals(["describe", "import"]),
    url: Schema.String,
    subpath: Schema.String,
    policy: Skill.UpdatePolicy,
    ref: Schema.String,
    /** A shared bearer or headers credential's ID; `""` for a public repository. */
    credential: Schema.String,
    name: Schema.String,
    id: Schema.String,
    createResources: Schema.Boolean,
  },
  (value) => [
    [["url"], isUrl(value.url.trim()), "Use an https:// Git repository URL"],
    [["subpath"], isSubpath(subpathOf(value.subpath)), "Use a relative directory, without .. or leading slashes"],
    [["ref"], filled(value.ref), "Name the branch, range or commit"],
    [
      ["credential"],
      value.credential === "" || !filled(value.url) || /^https?:\/\//i.test(value.url.trim()),
      "A credential is sent over HTTPS only; use the https:// URL",
    ],
    [["name"], value.step === "describe" || filled(value.name), "Give it a name"],
    [
      ["id"],
      value.step === "describe" || isSlug(value.id),
      "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit",
    ],
  ],
);

const sourceDefaults: typeof SourceForm.Type = {
  step: "describe",
  url: "",
  subpath: "",
  policy: "branch",
  ref: "main",
  credential: "",
  name: "",
  id: "",
  createResources: true,
};

const serverFields = { SkillSourceIdTaken: "id" } as const;

/** Turns on, for the signed-in user, every skill resource with the source's automatic tag. */
const turnOnTag = (source: Skill.SkillSource) => {
  const [tag] = Resource.autoTags(
    Resource.ResourceSpec.cases.Skill.make({ sourceId: source.id, skillName: null, servedName: null }),
    {
      id: source.id,
      repositoryUrl: source.git?.repositoryUrl ?? null,
    },
  );
  return tag === undefined
    ? Promise.resolve()
    : Api.run((api) =>
        api.rules.setState({
          payload: {
            owner: Rule.Owner.cases.User.make({}),
            action: "add",
            targets: [Bundle.Item.cases.Tag.make({ tag })],
          },
        }),
      ).then(() => undefined);
};

/** The IDs skill sources already have: a new source's ID is made unique against them. */
function useTakenSourceIds(): ReadonlySet<string> {
  const sources = useQuery(Api.skillSources);
  return useMemo(() => new Set((sources.data ?? []).map((source) => source.id)), [sources.data]);
}

/** Add a source: describe it, preview what it holds, then import it. */
function AddSource() {
  const taken = useTakenSourceIds();
  const navigate = useNavigate();
  const manages = useManages();

  const specOf = (value: typeof SourceForm.Type): Skill.SourceSpec => ({
    repositoryUrl: value.url.trim(),
    subpath: subpathOf(value.subpath),
    policy: value.policy,
    ref: value.ref.trim(),
    credentialId: value.credential === "" ? null : value.credential,
  });
  const preview = useMutation({
    meta: { error: { title: "Could not read the repository" } },
    mutationFn: (spec: Skill.SourceSpec) => Api.run((api) => api.skills.preview({ payload: spec })),
  });
  const create = useMutation({
    meta: {
      error: { title: "Could not import the source", fields: serverFields },
      invalidates: [Api.keys.skillSources, Api.keys.resources, ...Api.ruleChanges],
    },
    mutationFn: (value: typeof SourceForm.Type) =>
      Api.run((api) =>
        api.skills.create({
          payload: {
            repositoryUrl: value.url.trim(),
            subpath: subpathOf(value.subpath),
            policy: value.policy,
            ref: value.ref.trim(),
            credentialId: value.credential === "" ? null : value.credential,
            id: Skill.SkillSourceId.make(value.id.trim()),
            name: value.name.trim(),
            createResources: value.createResources,
            // Members import for themselves; an owner's or admin's import is the organization's unless their own
            // credential makes it theirs.
            personal: !manages,
          },
        }),
      ).then((source) =>
        // What an import adds is on for whoever imported it: one rule over the source's tag, which also picks up the
        // skills a later import of the same source adds.
        value.createResources ? turnOnTag(source).then(() => source) : source,
      ),
    onSuccess: (source) => navigate({ to: "/skills/$sourceId", params: { sourceId: source.id } }),
  });
  const form = useAppForm({
    defaultValues: sourceDefaults,
    validators: { onChange: SourceForm },
    onSubmit: ({ value, formApi }) =>
      value.step === "describe"
        ? preview.mutateAsync(specOf(value)).then(
            () => formApi.setFieldValue("step", "import"),
            () => undefined,
          )
        : create.mutateAsync(value).then(() => undefined, showOnField(formApi, serverFields)),
  });
  /** A changed description makes the preview stale: back to the first step. */
  const describeChanged = () => {
    preview.reset();
    form.setFieldValue("step", "describe");
  };

  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>Add skill source</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <form.AppField
          name="url"
          listeners={{
            onChange: ({ value }) => {
              // The name follows the repository until it is typed in; the ID follows the name.
              if (form.getFieldMeta("name")?.isDirty !== true) {
                form.setFieldValue("name", suggestId(value), { dontUpdateMeta: true });
              }
              describeChanged();
            },
          }}
        >
          {(field) => (
            <field.TextField
              label="Repository"
              inputClassName="font-mono"
              placeholder="https://github.com/org/skills.git"
              description="An HTTPS Git repository; pick a credential below for a private one."
              autoFocus
            />
          )}
        </form.AppField>
        <GitSourceFields form={form} fields={gitSourceFields} onChanged={describeChanged} />
        {preview.data === undefined ? null : (
          <>
            <div className="rounded-lg border p-3">
              <p className="mb-2 text-sm">
                <CommitLabel commit={preview.data.commit} /> from{" "}
                <span className="font-mono text-xs">{preview.data.resolvedRef}</span>: {preview.data.skills.length}{" "}
                skill
                {preview.data.skills.length === 1 ? "" : "s"}
              </p>
              <ul className="grid max-h-64 gap-1 overflow-y-auto text-sm">
                {preview.data.skills.map((skill) => (
                  <li key={skill.name} className="flex items-baseline gap-2">
                    <Badge variant="secondary">
                      <SkillName name={skill.name} />
                    </Badge>
                    <span className="line-clamp-1 text-muted-foreground">{skill.description}</span>
                  </li>
                ))}
              </ul>
              <ProblemList problems={preview.data.problems} />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <form.AppField name="name">{(field) => <field.TextField label="Name" maxLength={200} />}</form.AppField>
              <form.Subscribe selector={(state) => state.values.name}>
                {(name) => (
                  <form.AppField name="id">{(field) => <field.SlugField from={name} taken={taken} />}</form.AppField>
                )}
              </form.Subscribe>
            </div>
            <form.AppField name="createResources">
              {(field) => (
                <field.SwitchField label="Create a skill resource for each skill (named <source>-<skill> when the skill's name is taken)" />
              )}
            </form.AppField>
          </>
        )}
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          {preview.data === undefined ? (
            <form.SubmitButton pendingLabel="Fetching…">Preview</form.SubmitButton>
          ) : (
            <form.SubmitButton pendingLabel="Importing…" disabled={preview.data.skills.length === 0}>
              {`Import ${preview.data.skills.length} skills`}
            </form.SubmitButton>
          )}
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
