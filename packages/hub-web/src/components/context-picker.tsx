import { ContextTag, Selection, Session } from "@agx-hub/domain";
import type { Machine, Organization } from "@agx-hub/domain";
import { useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useId } from "react";
import * as Api from "#/api/Api.ts";
import { useContextTags } from "#/components/config.tsx";
import {
  FieldFrame,
  FieldRow,
  filled,
  formSchema,
  useAppForm,
  useFieldContext,
  submitHandler,
} from "#/components/form.tsx";
import { ComboboxControl } from "#/components/choice.tsx";
import { TagInput } from "#/components/tag-input.tsx";

const isContextTag = Schema.is(ContextTag.ContextTag);

/**
 * Where a selection is resolved for, as search parameters: one of the user's machines, what the connection works on
 * (a path or a Git remote), and context tags beyond the machine's (the harness as `harness:<name>`, a credential's or a
 * client's). My setup and Who gets what share them.
 */
export const ContextSearch = Schema.Struct({
  /** Whose selection it is, for owners and admins explaining another member's; the signed-in user's when absent. */
  user: Schema.optional(Schema.String),
  machine: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  remote: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
});
export type ContextSearch = typeof ContextSearch.Type;

/** The explain request the search describes; a machine the user does not have is left out. */
export const requestOf = (
  search: ContextSearch,
  machines: ReadonlyArray<Machine.Machine>,
): Selection.ExplainRequest => ({
  userId: search.user === undefined ? undefined : Session.UserId.make(search.user),
  machineId: machines.find((machine) => machine.id === search.machine)?.id ?? null,
  context:
    search.path !== undefined && search.path.trim() !== ""
      ? Selection.Context.cases.Path.make({ path: search.path.trim() })
      : search.remote !== undefined && search.remote.trim() !== ""
        ? Selection.Context.cases.GitRemote.make({ gitRemote: search.remote.trim() })
        : Selection.Context.cases.None.make({}),
  tags: contextTagsOf(search),
});

/** The search's extra context tags that are tags; a hand-edited URL may hold others. */
export const contextTagsOf = (search: ContextSearch): ReadonlyArray<ContextTag.ContextTag> =>
  ContextTag.union(search.tags ?? []).filter(isContextTag);

/** The machines of the person a selection is for: the signed-in user's own, or another member's. */
export const machinesOf = (user: string | undefined) =>
  Api.machinesOf(user === undefined ? undefined : Session.UserId.make(user));

const ContextForm = formSchema(
  {
    user: Schema.String,
    machine: Schema.String,
    kind: Schema.Literals(["None", "Path", "GitRemote"]),
    value: Schema.String,
    tags: Schema.Array(Schema.String),
  },
  (value) => [
    [
      ["value"],
      value.kind === "None" || filled(value.value),
      value.kind === "Path" ? "Enter a path" : "Enter a Git remote",
    ],
  ],
);
type ContextValues = typeof ContextForm.Type;

const valuesOf = (search: ContextSearch): ContextValues => ({
  user: search.user ?? "",
  machine: search.machine ?? "",
  kind: search.path !== undefined ? "Path" : search.remote !== undefined ? "GitRemote" : "None",
  value: search.path ?? search.remote ?? "",
  tags: contextTagsOf(search),
});

const searchOf = (values: ContextValues): ContextSearch => ({
  user: values.user === "" ? undefined : values.user,
  machine: values.machine === "" ? undefined : values.machine,
  path: values.kind === "Path" ? values.value.trim() : undefined,
  remote: values.kind === "GitRemote" ? values.value.trim() : undefined,
  tags: values.tags.length === 0 ? undefined : values.tags,
});

/** The machine field, over the machines of the person picked. */
function MachineField({ user }: { readonly user: string }) {
  const machines = useQuery(machinesOf(user === "" ? undefined : user));
  const field = useFieldContext<string>();
  return (
    <FieldFrame label="Machine">
      <ComboboxControl
        aria-label="Machine"
        value={field.state.value}
        onValueChange={(value) => field.handleChange(value)}
        placeholder={machines.isPending ? "Loading machines…" : "Any machine"}
        options={[
          { value: "", label: "Any machine" },
          ...(machines.data ?? []).map((machine) => ({ value: machine.id, label: machine.name })),
        ]}
      />
    </FieldFrame>
  );
}

/**
 * The context's extra tags: a harness (`harness:codex`) or any other. The machine's own show first, locked: agx hub
 * adds them.
 */
function ContextTagsField({ user, machine }: { readonly user: string; readonly machine: string }) {
  const machines = useQuery(machinesOf(user === "" ? undefined : user));
  const suggestions = useContextTags();
  const field = useFieldContext<ReadonlyArray<string>>();
  const id = useId();
  const chosen = machines.data?.find((candidate) => candidate.id === machine);
  return (
    <FieldFrame id={id} label="Context tags">
      <TagInput
        id={id}
        value={field.state.value}
        suggestions={suggestions}
        fixed={chosen === undefined ? [] : ContextTag.ofMachine(chosen)}
        onBlur={field.handleBlur}
        onChange={(tags) => field.handleChange(tags)}
      />
    </FieldFrame>
  );
}

/**
 * Pick the machine and context to resolve a selection for, and with `people` (owners and admins) the person;
 * `onApply` gets them as search parameters. Render it with `key` set to the current search, so it follows Back and
 * links.
 */
export function ContextPicker({
  search,
  onApply,
  submitLabel,
  people,
  me,
  className,
}: {
  readonly search: ContextSearch;
  readonly onApply: (search: ContextSearch) => void;
  readonly submitLabel: string;
  /** The members whose selection may be explained, besides the signed-in user; the person field shows only with them. */
  readonly people?: ReadonlyArray<Organization.Member> | undefined;
  readonly me?: string | undefined;
  readonly className?: string | undefined;
}) {
  const form = useAppForm({
    defaultValues: valuesOf(search),
    validators: { onChange: ContextForm },
    onSubmit: ({ value }) => onApply(searchOf(value)),
  });
  return (
    <form className={className} noValidate onSubmit={submitHandler(form)}>
      <form.Subscribe selector={(state) => state.values.kind}>
        {(kind) => (
          <FieldRow
            columns={[
              people === undefined ? null : "minmax(0,14rem)",
              "minmax(0,12rem)",
              "minmax(0,18rem)",
              "9rem",
              kind === "None" ? null : "minmax(0,1fr)",
              "auto",
            ]
              .filter((column) => column !== null)
              .join(" ")}
          >
            {people === undefined ? null : (
              <form.AppField name="user">
                {(field) => (
                  <field.ComboboxField
                    label="Person"
                    onValueChange={() => form.setFieldValue("machine", "")}
                    placeholder="Choose a person…"
                    options={people
                      .filter((member) => member.user.id !== me)
                      .map((member) => ({
                        value: member.user.id,
                        label: member.user.name,
                        detail: member.user.email,
                      }))}
                  />
                )}
              </form.AppField>
            )}
            <form.Subscribe selector={(state) => state.values.user}>
              {(user) => <form.AppField name="machine">{() => <MachineField user={user} />}</form.AppField>}
            </form.Subscribe>
            <form.Subscribe selector={(state) => [state.values.user, state.values.machine] as const}>
              {([user, machine]) => (
                <form.AppField name="tags">{() => <ContextTagsField user={user} machine={machine} />}</form.AppField>
              )}
            </form.Subscribe>
            <form.AppField name="kind">
              {(field) => (
                <field.SelectField
                  label="Project"
                  options={[
                    { value: "None", label: "No project" },
                    { value: "Path", label: "Path" },
                    { value: "GitRemote", label: "Git remote" },
                  ]}
                />
              )}
            </form.AppField>
            {kind === "None" ? null : (
              <form.AppField name="value">
                {(field) => (
                  <field.TextField
                    label={kind === "Path" ? "Path" : "Remote"}
                    inputClassName="font-mono"
                    placeholder={kind === "Path" ? "/work/acme/api" : "git@github.com:acme/api.git"}
                    maxLength={4000}
                  />
                )}
              </form.AppField>
            )}
            <div data-action>
              <form.AppForm>
                <form.SubmitButton>{submitLabel}</form.SubmitButton>
              </form.AppForm>
            </div>
          </FieldRow>
        )}
      </form.Subscribe>
    </form>
  );
}

/** A key that changes with the search, for remounting the picker when the URL moves. */
export const contextKey = (search: ContextSearch): string =>
  [search.user ?? "", search.machine ?? "", search.path ?? "", search.remote ?? "", ...(search.tags ?? [])].join(
    "\u0000",
  );
