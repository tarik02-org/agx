/**
 * Adding and editing one kind of resource on its own page: instructions, a system prompt edit, a prompt, or a skill
 * from a source. The kind
 * is decided before the page opens, so the form only has that kind's fields. What you add is yours and on for you;
 * sharing it is a later step on its page.
 */
import * as Resource from "@agx-hub/domain/Resource";
import type * as Rule from "@agx-hub/domain/Rule";
import type { AnyFieldApi } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { ArrowDown, ArrowUp, Plus, Save, Trash2 } from "lucide-react";
import { useId, useMemo } from "react";
import { createPortal } from "react-dom";
import * as Api from "#/api/Api.ts";
import * as Resources from "#/api/Resources.ts";
import { runtime } from "#/api/runtime.ts";
import { keepForMe } from "#/components/turn-on.ts";
import { LoadAlert } from "#/components/errors.tsx";
import {
  FieldFrame,
  filled,
  formSchema,
  showOnField,
  submitHandler,
  useAppForm,
  useFieldContext,
  useFieldError,
} from "#/components/form.tsx";
import { skillLabel } from "#/components/skill-name.tsx";
import * as Edits from "#/components/system-prompt-edit.ts";
import { SystemPromptPreview } from "#/components/system-prompt-preview.tsx";
import type { PreviewSearch } from "#/components/system-prompt-preview.tsx";
import { originLine } from "#/components/skills.tsx";
import { tagSuggestions } from "#/components/tags.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Switch } from "#/components/ui/switch.tsx";

export type EditorKind = "Instructions" | "Prompt" | "Skill" | "SystemPrompt";

const isSlug = Schema.is(Resource.Slug);
const isSkillName = Schema.is(Resource.SkillName);
const isOrder = Schema.is(Resource.InstructionsOrder);
const slugMessage = "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit";

const ArgumentValues = Schema.Struct({ name: Schema.String, description: Schema.String, required: Schema.Boolean });

const EditorValues = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  labels: Schema.Array(Schema.String),
  content: Schema.String,
  order: Schema.String,
  message: Schema.String,
  // mutable: TanStack Form only offers array helpers (push, move, remove) over mutable arrays
  arguments: Schema.mutable(Schema.Array(ArgumentValues)),
  template: Schema.String,
  sourceId: Schema.String,
  skillName: Schema.String,
  servedName: Schema.String,
  // A system prompt edit's own fields; it shares `content` and `order` with instructions.
  target: Edits.fields.target,
  mode: Edits.fields.mode,
  patch: Edits.fields.patch,
  onMiss: Edits.fields.onMiss,
});
type EditorValues = typeof EditorValues.Type;

const rulesFor = (kind: EditorKind) =>
  formSchema(EditorValues.fields, (value) => [
    [["name"], filled(value.name), "Give it a name"],
    [["id"], isSlug(value.id), slugMessage],
    [["sourceId"], kind !== "Skill" || value.sourceId !== "", "Choose the skill source"],
    [["skillName"], kind !== "Skill" || value.skillName !== "", "Choose a skill of the source"],
    [
      ["servedName"],
      kind !== "Skill" || value.servedName === "" || isSkillName(value.servedName),
      "Use lowercase letters and digits in words joined by single hyphens, at most 64",
    ],
    [
      ["order"],
      kind !== "Instructions" || (value.order.trim() !== "" && isOrder(Number(value.order))),
      "Use a whole number; lower comes first",
    ],
    // A system prompt edit checks its text only in the modes that show it (`Edits.rules`).
    [["content"], kind === "SystemPrompt" || value.content.length <= 200_000, "Keep it under 200,000 characters"],
    [["message"], value.message.trim().length <= 200, "Keep the note under 200 characters"],
    [["template"], value.template.length <= 200_000, "Keep it under 200,000 characters"],
    ...value.arguments.map((argument, index): readonly [ReadonlyArray<PropertyKey>, boolean, string] => [
      ["arguments", index, "name"],
      kind !== "Prompt" || filled(argument.name),
      "Name the argument",
    ]),
    ...(kind === "SystemPrompt" ? Edits.rules(value) : []),
  ]);

const blank: EditorValues = {
  id: "",
  name: "",
  description: "",
  labels: [],
  content: "",
  order: String(Resource.defaultInstructionsOrder),
  message: "",
  arguments: [],
  template: "",
  sourceId: "",
  skillName: "",
  servedName: "",
  target: Edits.blank.target,
  mode: Edits.blank.mode,
  patch: [],
  onMiss: Edits.blank.onMiss,
};

const valuesOf = (resource: Resource.Resource): EditorValues => {
  const base = {
    ...blank,
    id: resource.id,
    name: resource.name,
    description: resource.description,
    labels: resource.labels,
  };
  return Resource.ResourceSpec.match(resource.spec, {
    McpServer: (): EditorValues => base,
    Skill: (skill): EditorValues => ({
      ...base,
      sourceId: skill.sourceId ?? "",
      skillName: skill.skillName ?? "",
      servedName: skill.servedName ?? "",
    }),
    Instructions: (instructions): EditorValues => ({
      ...base,
      content: instructions.content,
      order: String(instructions.order),
    }),
    Prompt: (prompt): EditorValues => ({ ...base, arguments: [...prompt.arguments], template: prompt.template }),
    SystemPrompt: (edit): EditorValues => ({ ...base, ...Edits.valuesOf(edit) }),
  });
};

const specOf = (kind: EditorKind, values: EditorValues): Resource.ResourceSpec =>
  Match.value(kind).pipe(
    Match.when("Skill", () =>
      Resource.ResourceSpec.cases.Skill.make({
        sourceId: values.sourceId === "" ? null : values.sourceId,
        skillName: values.sourceId === "" || values.skillName === "" ? null : values.skillName,
        servedName: values.servedName.trim() === "" ? null : values.servedName.trim(),
      }),
    ),
    Match.when("Instructions", () =>
      Resource.ResourceSpec.cases.Instructions.make({ content: values.content, order: Number(values.order) }),
    ),
    Match.when("Prompt", () =>
      Resource.ResourceSpec.cases.Prompt.make({
        arguments: values.arguments.map((argument) => ({
          name: argument.name.trim(),
          description: argument.description.trim(),
          required: argument.required,
        })),
        template: values.template,
      }),
    ),
    Match.when("SystemPrompt", () => Resource.ResourceSpec.cases.SystemPrompt.make(Edits.specOf(values))),
    Match.exhaustive,
  );

const serverFields = { ResourceIdTaken: "id" } as const;

const targetChoices = (["base", "host"] as const).map((value) => ({ value, label: Edits.targetLabels[value] }));
const modeChoices = (["append", "prepend", "replace", "patch"] as const).map((value) => ({
  value,
  label: Edits.modeLabels[value],
  detail: Edits.modeDetails[value],
}));
const opChoices = (["remove_section", "replace", "insert_before", "insert_after"] as const).map((value) => ({
  value,
  label: Edits.opLabels[value],
}));
const onMissChoices = [
  { value: "warn", label: "Skip it, apply the rest, and warn" },
  { value: "skip", label: "Leave the whole edit out" },
];

const contentDescriptions: Readonly<Record<EditorValues["mode"], string>> = {
  append: "Added after the prompt, with a blank line between.",
  prepend: "Added before the prompt, with a blank line between.",
  replace: "Replaces the prompt and the edits ordered before this one.",
  patch: "",
};

const nouns: Readonly<Record<EditorKind, string>> = {
  Instructions: "the instructions",
  Prompt: "the prompt",
  Skill: "the skill",
  SystemPrompt: "the system prompt edit",
};

/**
 * The form of one resource of `kind`: new (`resource` undefined: created as yours and turned on for you), or one to
 * change. With `actions`, its Save button goes there (the page's header), not under the form.
 */
export function ResourceEditor({
  kind,
  resource,
  editable = true,
  onSaved,
  initial,
  turnOnWhen,
  actions,
  preview,
}: {
  readonly kind: EditorKind;
  readonly resource: Resource.Resource | undefined;
  readonly editable?: boolean;
  readonly onSaved: (saved: Resource.Resource) => Promise<void> | void;
  /** Values a new one starts from, such as the skill a page was opened for. */
  readonly initial?: Partial<EditorValues> | undefined;
  /** Where a new one is turned on for its creator (My setup's selected place); everywhere when absent. */
  readonly turnOnWhen?: Rule.Conditions | undefined;
  /** Where the Save button goes instead of under the form; it submits the form by its ID from there. */
  readonly actions?: HTMLElement | null | undefined;
  /** A system prompt edit's preview choices, kept in the page's search; no preview without them. */
  readonly preview?: { readonly search: PreviewSearch; readonly onSearch: (patch: PreviewSearch) => void } | undefined;
}) {
  const formId = useId();
  const resources = useQuery(Api.resources);
  const skillSources = useQuery({ ...Api.skillSources, enabled: kind === "Skill" });
  const takenIds = useMemo(
    () =>
      new Set(
        (resources.data ?? []).filter((candidate) => candidate.id !== resource?.id).map((candidate) => candidate.id),
      ),
    [resources.data, resource?.id],
  );
  const save = useMutation({
    mutationFn: (values: EditorValues) => {
      const note = values.message.trim();
      const baseFields = {
        name: values.name.trim(),
        description: values.description.trim(),
        spec: specOf(kind, values),
        labels: values.labels,
      };
      const fields = kind === "Instructions" && note !== "" ? { ...baseFields, message: note } : baseFields;
      return resource !== undefined
        ? runtime.runPromise(Resources.update(resource.id, fields))
        : runtime.runPromise(
            Resources.createShared(
              { ...fields, id: Resource.ResourceId.make(values.id), personal: true },
              keepForMe(turnOnWhen),
            ),
          );
    },
    // A new one is shared with its creator, which writes a rule.
    meta: {
      error: { title: `Could not save ${nouns[kind]}`, fields: serverFields },
      invalidates: [Api.keys.resources, Api.keys.rules, Api.keys.selection],
    },
  });
  const form = useAppForm({
    defaultValues: resource === undefined ? { ...blank, ...initial } : valuesOf(resource),
    validators: { onChange: rulesFor(kind) },
    onSubmit: ({ value, formApi }) =>
      save.mutateAsync(value).then((saved) => onSaved(saved), showOnField(formApi, serverFields)),
  });

  return (
    <form id={formId} className="grid gap-5" noValidate onSubmit={submitHandler(form)}>
      <fieldset disabled={!editable} className="grid gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <form.AppField name="name">
            {(field) => <field.TextField label="Name" maxLength={200} autoFocus={resource === undefined} />}
          </form.AppField>
          <form.Subscribe selector={(state) => state.values.name}>
            {(name) => (
              <form.AppField name="id">
                {(field) => <field.SlugField from={name} taken={takenIds} saved={resource !== undefined} />}
              </form.AppField>
            )}
          </form.Subscribe>
        </div>
        <form.AppField name="description">
          {(field) => (
            <field.TextareaField
              label="Description"
              maxLength={2000}
              description="A line for you and the people you share it with; harnesses do not see it."
            />
          )}
        </form.AppField>

        {kind === "Instructions" ? (
          <>
            <form.AppField name="content">
              {(field) => (
                <field.MarkdownField
                  label="Instructions (Markdown)"
                  readOnly={!editable}
                  editorClassName="[&_.cm-editor]:min-h-72"
                  placeholder="How you like to work: conventions, context, what to avoid…"
                  description="Harnesses get these as agx hub's server instructions, with everything else that is on."
                />
              )}
            </form.AppField>
            <form.AppField name="order">
              {(field) => (
                <field.TextField
                  label="Order"
                  inputMode="numeric"
                  className="sm:max-w-40"
                  description="Where these go among the other instructions harnesses get: lower first (default 500)."
                />
              )}
            </form.AppField>
          </>
        ) : null}

        {kind === "SystemPrompt" ? (
          <form.Subscribe selector={(state) => [state.values.target, state.values.mode] as const}>
            {([target, mode]) => (
              <>
                <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
                  <form.AppField name="target">
                    {(field) => (
                      <field.SelectField
                        label="Edits"
                        disabled={!editable}
                        options={targetChoices}
                        description="The harness's own default prompt, or what a host application (T3 Code, an Agent SDK app) adds to it. agx's instructions come after either."
                      />
                    )}
                  </form.AppField>
                  <form.AppField name="mode">
                    {(field) => <field.SelectField label="How" disabled={!editable} options={modeChoices} />}
                  </form.AppField>
                  <form.AppField name="order">
                    {(field) => (
                      <field.TextField
                        label="Order"
                        inputMode="numeric"
                        description="Where this edit applies among the others of its target: lower first (default 500), then by ID."
                      />
                    )}
                  </form.AppField>
                </div>
                {mode === "patch" ? (
                  <>
                    <form.Field name="patch" mode="array">
                      {(field) => (
                        <fieldset className="grid gap-2">
                          <legend className="mb-2 text-sm font-medium">Operations</legend>
                          <p className="-mt-1 text-xs text-muted-foreground">
                            Applied in this order; each matches text exactly as written, case and spaces included.
                          </p>
                          {field.state.value.length === 0 ? (
                            <p className="text-xs text-muted-foreground">No operations.</p>
                          ) : null}
                          {field.state.value.map((op, index) => (
                            // Operations have no identity besides their place; reordering moves the values with it
                            <div key={index} className="grid gap-3 rounded-lg border p-3">
                              <div className="flex flex-wrap items-end gap-2">
                                <span className="pb-1.5 font-mono text-xs text-muted-foreground tabular-nums">
                                  {index + 1}.
                                </span>
                                <form.AppField name={`patch[${index}].op`}>
                                  {(sub) => (
                                    <sub.SelectField className="min-w-44" disabled={!editable} options={opChoices} />
                                  )}
                                </form.AppField>
                                {editable ? (
                                  <div className="ml-auto flex">
                                    <Button
                                      type="button"
                                      size="icon-sm"
                                      variant="ghost"
                                      aria-label="Move up"
                                      disabled={index === 0}
                                      onClick={() => field.moveValue(index, index - 1)}
                                    >
                                      <ArrowUp />
                                    </Button>
                                    <Button
                                      type="button"
                                      size="icon-sm"
                                      variant="ghost"
                                      aria-label="Move down"
                                      disabled={index === field.state.value.length - 1}
                                      onClick={() => field.moveValue(index, index + 1)}
                                    >
                                      <ArrowDown />
                                    </Button>
                                    <Button
                                      type="button"
                                      size="icon-sm"
                                      variant="ghost"
                                      aria-label="Remove operation"
                                      onClick={() => field.removeValue(index)}
                                    >
                                      <Trash2 />
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                              {Match.value(op.op).pipe(
                                Match.when("remove_section", () => (
                                  <form.AppField name={`patch[${index}].heading`}>
                                    {(sub) => (
                                      <sub.TextField
                                        label="Heading"
                                        inputClassName="font-mono"
                                        placeholder="## Personality"
                                        description="The heading line, as written. The section goes through the line before the next heading of its level or higher, outside code blocks."
                                      />
                                    )}
                                  </form.AppField>
                                )),
                                Match.when("replace", () => (
                                  <>
                                    <form.AppField name={`patch[${index}].match`}>
                                      {(sub) => (
                                        <sub.MarkdownField
                                          label="Find"
                                          readOnly={!editable}
                                          editorClassName="[&_.cm-editor]:min-h-10"
                                          placeholder="Text of the prompt, exactly"
                                        />
                                      )}
                                    </form.AppField>
                                    <form.AppField name={`patch[${index}].with`}>
                                      {(sub) => (
                                        <sub.MarkdownField
                                          label="Replace with"
                                          readOnly={!editable}
                                          editorClassName="[&_.cm-editor]:min-h-10"
                                          placeholder="Empty removes it"
                                        />
                                      )}
                                    </form.AppField>
                                    <form.AppField name={`patch[${index}].all`}>
                                      {(sub) => (
                                        <sub.SwitchField size="sm" label="Every occurrence, not only the first" />
                                      )}
                                    </form.AppField>
                                  </>
                                )),
                                Match.whenOr("insert_before", "insert_after", (kind) => (
                                  <>
                                    <form.AppField name={`patch[${index}].anchor`}>
                                      {(sub) => (
                                        <sub.MarkdownField
                                          label={kind === "insert_before" ? "Before" : "After"}
                                          readOnly={!editable}
                                          editorClassName="[&_.cm-editor]:min-h-10"
                                          placeholder="Text of the prompt, exactly; its first occurrence"
                                        />
                                      )}
                                    </form.AppField>
                                    <form.AppField name={`patch[${index}].text`}>
                                      {(sub) => (
                                        <sub.MarkdownField
                                          label="Insert"
                                          readOnly={!editable}
                                          editorClassName="[&_.cm-editor]:min-h-10"
                                          description="Inserted exactly as written; add the line breaks it needs."
                                        />
                                      )}
                                    </form.AppField>
                                  </>
                                )),
                                Match.exhaustive,
                              )}
                            </div>
                          ))}
                          <PatchError field={field} />
                          {editable ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="w-fit"
                              onClick={() => field.pushValue(Edits.blankOp())}
                            >
                              <Plus />
                              Add operation
                            </Button>
                          ) : null}
                        </fieldset>
                      )}
                    </form.Field>
                    <form.AppField name="onMiss">
                      {(field) => (
                        <field.SelectField
                          label="When an operation finds nothing"
                          className="sm:max-w-80"
                          disabled={!editable}
                          options={onMissChoices}
                        />
                      )}
                    </form.AppField>
                    {target === "base" ? (
                      <p className="text-xs text-muted-foreground">
                        Patching a harness&apos;s default prompt needs the default: agx launchers capture it for the
                        harness version and model they launch, then give the harness the patched prompt in its place.
                      </p>
                    ) : null}
                  </>
                ) : (
                  <form.AppField name="content">
                    {(field) => (
                      <field.MarkdownField
                        label={mode === "replace" ? "Replacement (Markdown)" : "Text (Markdown)"}
                        readOnly={!editable}
                        editorClassName="[&_.cm-editor]:min-h-48"
                        placeholder={
                          mode === "replace"
                            ? "The whole prompt the harness gets instead…"
                            : "What to add to the prompt…"
                        }
                        description={contentDescriptions[mode]}
                      />
                    )}
                  </form.AppField>
                )}
              </>
            )}
          </form.Subscribe>
        ) : null}

        {kind === "Prompt" ? (
          <>
            <form.AppField name="template">
              {(field) => (
                <field.MarkdownField
                  label="Template"
                  readOnly={!editable}
                  placeholder="Review {{file}} for…"
                  description="{{argument}} becomes the argument's value when a harness uses the prompt."
                />
              )}
            </form.AppField>
            <form.Field name="arguments" mode="array">
              {(field) => (
                <fieldset className="grid gap-2">
                  <legend className="mb-2 text-sm font-medium">Arguments</legend>
                  {field.state.value.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No arguments.</p>
                  ) : null}
                  {field.state.value.map((_, index) => (
                    // Arguments have no identity besides their place; reordering moves the values with it
                    <div key={index} className="flex flex-wrap items-start gap-2 rounded-lg border p-2">
                      <form.AppField name={`arguments[${index}].name`}>{() => <ArgumentName />}</form.AppField>
                      <form.Field name={`arguments[${index}].description`}>
                        {(sub) => (
                          <Input
                            aria-label="Argument description"
                            className="min-w-40 flex-1"
                            placeholder="What it is for"
                            value={sub.state.value}
                            maxLength={2000}
                            onChange={(event) => sub.handleChange(event.target.value)}
                          />
                        )}
                      </form.Field>
                      <form.Field name={`arguments[${index}].required`}>
                        {(sub) => (
                          <label className="flex h-8 items-center gap-2 text-sm">
                            <Switch
                              size="sm"
                              checked={sub.state.value}
                              onCheckedChange={(checked) => sub.handleChange(checked)}
                            />
                            Required
                          </label>
                        )}
                      </form.Field>
                      <div className="flex">
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-label="Move up"
                          disabled={index === 0}
                          onClick={() => field.moveValue(index, index - 1)}
                        >
                          <ArrowUp />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-label="Move down"
                          disabled={index === field.state.value.length - 1}
                          onClick={() => field.moveValue(index, index + 1)}
                        >
                          <ArrowDown />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-label="Remove argument"
                          onClick={() => field.removeValue(index)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </div>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-fit"
                    onClick={() => field.pushValue({ name: "", description: "", required: false })}
                  >
                    <Plus />
                    Add argument
                  </Button>
                </fieldset>
              )}
            </form.Field>
          </>
        ) : null}

        {kind === "Skill" ? (
          <form.Subscribe selector={(state) => state.values.sourceId}>
            {(sourceId) => (
              <div className="grid gap-4 sm:grid-cols-2">
                <form.AppField name="sourceId">
                  {(field) => (
                    <field.ComboboxField
                      label="Skill source"
                      placeholder="Choose a source…"
                      onValueChange={() => {
                        form.setFieldValue("skillName", "");
                        form.setFieldValue("servedName", "");
                      }}
                      options={(skillSources.data ?? []).map((source) => ({
                        value: source.id,
                        label: source.name,
                        detail: originLine(source),
                      }))}
                    />
                  )}
                </form.AppField>
                <form.AppField name="skillName">
                  {(field) => (
                    <field.ComboboxField
                      label="Skill"
                      disabled={sourceId === ""}
                      placeholder="Choose a skill…"
                      onValueChange={(value) => form.setFieldValue("servedName", value)}
                      options={(skillSources.data?.find((source) => source.id === sourceId)?.skills ?? []).map(
                        (skill) => ({ value: skill.name, label: skillLabel(skill.name), detail: skill.description }),
                      )}
                    />
                  )}
                </form.AppField>
                <form.Subscribe selector={(state) => state.values.skillName}>
                  {(skillName) => (
                    <form.AppField name="servedName">
                      {(field) => (
                        <field.TextField
                          label="Served as"
                          className="sm:col-span-2"
                          inputClassName="font-mono"
                          placeholder={skillName === "" ? "the skill's name" : skillName}
                          maxLength={64}
                          description="The name harnesses get the skill under. Give another one when two skills share a name; empty is the skill's own."
                        />
                      )}
                    </form.AppField>
                  )}
                </form.Subscribe>
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  The source&apos;s locked version of the skill is served; the source keeps it up to date.
                </p>
                <LoadAlert query={skillSources} what="the skill sources" className="sm:col-span-2" />
              </div>
            )}
          </form.Subscribe>
        ) : null}

        <form.AppField name="labels">
          {(field) => (
            <field.TagsField suggestions={tagSuggestions(resources.data ?? [])} fixed={resource?.autoLabels ?? []} />
          )}
        </form.AppField>

        {kind === "Instructions" && resource !== undefined && editable ? (
          <form.AppField name="message">
            {(field) => (
              <field.TextField
                label="Change note"
                maxLength={200}
                placeholder="What changed? (optional)"
                description="Shown in the version history."
              />
            )}
          </form.AppField>
        ) : null}
      </fieldset>
      {kind === "SystemPrompt" && preview !== undefined ? (
        <form.Subscribe selector={(state) => state.values}>
          {(values) => (
            <SystemPromptPreview
              resourceId={values.id}
              values={values}
              search={preview.search}
              onSearch={preview.onSearch}
            />
          )}
        </form.Subscribe>
      ) : null}
      {editable ? (
        <form.AppForm>
          {/* Nothing to save until something changed; a new one can be added as it starts. */}
          <form.Subscribe selector={(state) => state.isDefaultValue}>
            {(unchanged) => {
              const button = (
                <form.SubmitButton form={formId} pendingLabel="Saving…" disabled={resource !== undefined && unchanged}>
                  {resource === undefined ? (
                    "Add and turn on for me"
                  ) : (
                    <>
                      <Save />
                      Save
                    </>
                  )}
                </form.SubmitButton>
              );
              return actions === undefined || actions === null ? (
                <div className="flex gap-2">{button}</div>
              ) : (
                createPortal(button, actions)
              );
            }}
          </form.Subscribe>
        </form.AppForm>
      ) : null}
    </form>
  );
}

function ArgumentName() {
  const field = useFieldContext<string>();
  const error = useFieldError(field);
  return (
    <FieldFrame className="w-40 gap-1" error={error}>
      <Input
        aria-label="Argument name"
        aria-invalid={error !== undefined}
        className="font-mono"
        placeholder="name"
        value={field.state.value}
        maxLength={100}
        onBlur={field.handleBlur}
        onChange={(event) => field.handleChange(event.target.value)}
      />
    </FieldFrame>
  );
}

/** What is wrong with a patch's list as a whole (none yet, too many), under its operations. */
function PatchError({ field }: { readonly field: AnyFieldApi }) {
  const error = useFieldError(field);
  return error === undefined ? null : <p className="text-xs text-destructive">{error}</p>;
}
