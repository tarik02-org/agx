/**
 * Writing a new skill: the editor opens on a draft `SKILL.md` with the cursor in its body, and nothing exists until the
 * first save, which makes the skill, its first version, its new source (when it goes into one) and its skill resource,
 * turned on for the writer, in one call. Opened from My setup, it is turned on where the page was showing.
 */
import * as Resource from "@agx-hub/domain/Resource";
import * as Skill from "@agx-hub/domain/Skill";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Save } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import * as Api from "#/api/Api.ts";
import { runtime } from "#/api/runtime.ts";
import * as Skills from "#/api/Skills.ts";
import { ComboboxControl } from "#/components/choice.tsx";
import { useManages } from "#/components/config.tsx";
import { filled } from "#/components/form.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { pathsOf, SkillFiles } from "#/components/skill-files.tsx";
import { TurnOnSearch } from "#/components/turn-on.ts";
import { LeaveGuard } from "#/components/leave-guard.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Field, FieldError, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { draftFilesOf, withText } from "#/lib/skill-files.ts";
import type { Files } from "#/lib/skill-files.ts";

const NewSkillSearch = Schema.Struct({
  ...TurnOnSearch.fields,
  /** The local source to write it into, when opened from one; the writer's first own one otherwise. */
  source: Schema.optional(Schema.String),
  /** The file open in the editor; `SKILL.md` when absent. */
  file: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/skills/new")({
  head: () => ({ meta: [{ title: pageTitle("Write a skill") }] }),
  validateSearch: Schema.toStandardSchemaV1(NewSkillSearch),
  component: NewSkill,
});

const skeleton = "---\nname: \ndescription: \n---\n\n";

const initialDraft: Files = new Map([
  ["SKILL.md", { path: "SKILL.md", executable: false, text: skeleton, hash: null, upload: null, size: 0 }],
]);

const noFiles: Files = new Map();

const isSkillName = Schema.is(Resource.SkillName);
const isSkillExists = Schema.is(Skill.SkillExists);

/** The choice of the source picker that writes into a new source. */
const newSource = "";

function NewSkill() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const manages = useManages();
  const me = useQuery(Api.me);
  const sources = useQuery(Api.skillSources);
  const nameId = useId();
  const descriptionId = useId();

  const [draft, setDraft] = useState<Files>(initialDraft);
  const skillMd = draft.get("SKILL.md")?.text ?? null;
  // `SKILL.md`'s frontmatter is the truth for the name and description; the fields above the editor write it.
  const fields = skillMd === null ? Option.none() : Skill.skillMdFields(skillMd);
  const name = Option.match(fields, { onNone: () => "", onSome: (found) => found.name.trim() });
  const description = Option.match(fields, { onNone: () => "", onSome: (found) => found.description });
  const setField = (field: Skill.SkillMdField, value: string) => {
    if (skillMd === null) {
      return;
    }
    create.reset();
    Option.map(Skill.withSkillMdField(skillMd, field, value), (text) => setDraft(withText(draft, "SKILL.md", text)));
  };

  const userId = me.data?.user.id;
  // The writer's own local sources first; owners and admins also write into the organization's.
  const writable = useMemo(
    () =>
      (sources.data ?? [])
        .filter(
          (source) => source.kind === "local" && (source.ownerId === userId || (source.ownerId === null && manages)),
        )
        .toSorted((a, b) => Number(a.ownerId === null) - Number(b.ownerId === null)),
    [sources.data, userId, manages],
  );
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const fallback = writable.find((source) => source.id === search.source)?.id ?? writable[0]?.id ?? newSource;
  const target =
    picked !== undefined && (picked === newSource || writable.some((source) => source.id === picked))
      ? picked
      : fallback;

  const [attempted, setAttempted] = useState(false);
  const nameProblem = isSkillName(name)
    ? undefined
    : name === ""
      ? "Name the skill"
      : "Use lowercase letters and digits in words joined by single hyphens";
  const descriptionProblem = filled(description) ? undefined : "Say what the skill is for and when to use it";
  const unreadable = Option.isNone(fields);

  const saved = useRef(false);
  const create = useMutation({
    mutationFn: () => {
      const taken = new Set((sources.data ?? []).map((source) => source.id));
      return runtime.runPromise(
        Skills.createSkill({
          target:
            target === newSource
              ? Skill.LocalTarget.cases.New.make({
                  id: Skill.SkillSourceId.make(Resource.uniqueSlug(Resource.slugify(name) || "skills", taken)),
                  name,
                })
              : Skill.LocalTarget.cases.Existing.make({ sourceId: Skill.SkillSourceId.make(target) }),
          name,
          message: `Create ${name}`,
          files: draftFilesOf(draft),
          turnOnWhen: search.setup?.when ?? {},
        }),
      );
    },
    meta: {
      error: { title: "Could not save the skill", fields: { SkillExists: "name" } },
      invalidates: [Api.keys.skillSources, Api.keys.resources, Api.keys.rules, Api.keys.selection],
    },
    onSuccess: (created) => {
      saved.current = true;
      return navigate({
        to: "/skills/$sourceId/$skillName/edit",
        params: { sourceId: created.sourceId, skillName: created.skillName },
        replace: true,
      });
    },
  });
  const clash = isSkillExists(create.error);
  const save = () => {
    setAttempted(true);
    if (nameProblem === undefined && descriptionProblem === undefined && !unreadable) {
      create.mutate();
    }
  };

  const dirty = draft !== initialDraft;

  const paths = pathsOf(draft, noFiles);
  const selected = search.file !== undefined && paths.includes(search.file) ? search.file : "SKILL.md";
  const select = (path: string) =>
    void navigate({ to: ".", search: (prev) => ({ ...prev, file: path === "SKILL.md" ? undefined : path }) });
  const status = new Map(paths.map((path) => [path, "added" as const]));

  const sourceOptions = [
    {
      value: newSource,
      label: `A new source${name === "" ? "" : `, ${name}`}`,
      detail: "Yours",
    },
    ...writable.map((source) => ({
      value: source.id,
      label: source.name,
      detail: source.ownerId === null ? "The organization's" : "Yours",
    })),
  ];

  return (
    <>
      <PageHeader
        title="Write a skill"
        description={
          search.setup === undefined
            ? "Nothing is created until you save; then it is yours and on for you."
            : "Nothing is created until you save; then it is yours and on for you where My setup was showing."
        }
        crumbs={[
          search.setup === undefined
            ? { label: "Skills", link: { to: "/skills" } }
            : { label: "My setup", link: { to: "/setup", search: search.setup.page } },
        ]}
      />
      {sources.isPending || me.isPending ? (
        <Loading />
      ) : (
        <div className="grid gap-4">
          <div className="grid gap-3 rounded-xl border p-4">
            <div className="flex flex-wrap items-start gap-3">
              <Field data-invalid={(attempted && nameProblem !== undefined) || clash} className="w-full max-w-sm">
                <FieldLabel htmlFor={nameId}>Name</FieldLabel>
                <Input
                  id={nameId}
                  className="font-mono"
                  placeholder="write-release-notes"
                  value={name}
                  disabled={unreadable}
                  aria-invalid={(attempted && nameProblem !== undefined) || clash}
                  // A name is lowercase words joined by hyphens: a space typed between words becomes one.
                  onChange={(event) =>
                    setField("name", event.target.value.trimStart().toLowerCase().replaceAll(/\s+/g, "-"))
                  }
                />
                {clash ? (
                  <FieldError>That source already has a skill of this name; pick another name or source.</FieldError>
                ) : attempted && nameProblem !== undefined ? (
                  <FieldError>{nameProblem}</FieldError>
                ) : null}
              </Field>
              <div className="flex flex-wrap items-center gap-2 pt-7 text-sm text-muted-foreground sm:ml-auto">
                <span>in</span>
                <ComboboxControl
                  size="sm"
                  className="w-56"
                  aria-label="Source"
                  value={target}
                  onValueChange={(next) => {
                    create.reset();
                    setPicked(next);
                  }}
                  options={sourceOptions}
                  searchPlaceholder="Search sources…"
                />
                <Button disabled={create.isPending} onClick={save}>
                  <Save />
                  {create.isPending ? "Saving…" : "Save"}
                </Button>
              </div>
            </div>
            <Field data-invalid={attempted && descriptionProblem !== undefined}>
              <FieldLabel htmlFor={descriptionId}>Description</FieldLabel>
              <Textarea
                id={descriptionId}
                rows={2}
                maxLength={1024}
                placeholder="What the skill does, and when an agent should load it"
                value={description}
                disabled={unreadable}
                aria-invalid={attempted && descriptionProblem !== undefined}
                onChange={(event) => setField("description", event.target.value)}
              />
              {attempted && descriptionProblem !== undefined ? <FieldError>{descriptionProblem}</FieldError> : null}
            </Field>
            {unreadable ? (
              <p className="text-sm text-muted-foreground">
                The SKILL.md frontmatter is not a YAML mapping; fix it in the editor to set the name and description
                here.
              </p>
            ) : null}
          </div>
          <SkillFiles
            draft={draft}
            baseFiles={noFiles}
            setDraft={setDraft}
            selected={selected}
            select={select}
            status={status}
            editorKey="new"
            focusSkillMd
          />
        </div>
      )}
      <LeaveGuard
        blocking={() => dirty && !saved.current}
        title="Leave without saving?"
        description="This skill is not saved yet; leaving loses what you wrote."
        stayLabel="Keep writing"
        actions={(leave) => (
          <Button variant="destructive" onClick={leave}>
            Discard and leave
          </Button>
        )}
      />
    </>
  );
}
