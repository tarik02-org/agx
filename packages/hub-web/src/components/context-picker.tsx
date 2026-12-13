import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Selection from "@agx-hub/domain/Selection";
import * as Session from "@agx-hub/domain/Session";
import type * as Client from "@agx-hub/domain/Client";
import type * as Organization from "@agx-hub/domain/Organization";
import { useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useId } from "react";
import * as Api from "#/api/Api.ts";
import { useContextSignals } from "#/components/config.tsx";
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
import { cn } from "cn";

const isContextSignal = Schema.is(ContextSignal.ContextSignal);

/**
 * Where a selection is resolved for, as search parameters: one of the user's clients, what the session works on (a
 * path or a Git remote), and context signals beyond the client's (the harness as `harness:<name>`, a request's).
 */
export const ContextSearch = Schema.Struct({
  /** Whose selection it is, for owners and admins explaining another member's; the signed-in user's when absent. */
  user: Schema.optional(Schema.String),
  client: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  remote: Schema.optional(Schema.String),
  signals: Schema.optional(Schema.Array(Schema.String)),
});
export type ContextSearch = typeof ContextSearch.Type;

/** The explain request the search describes; a client the user does not have is left out. */
export const requestOf = (search: ContextSearch, clients: ReadonlyArray<Client.Client>): Selection.ExplainRequest => ({
  userId: search.user === undefined ? undefined : Session.UserId.make(search.user),
  clientId: clients.find((client) => client.id === search.client)?.id ?? null,
  context:
    search.path !== undefined && search.path.trim() !== ""
      ? Selection.Context.cases.Path.make({ path: search.path.trim() })
      : search.remote !== undefined && search.remote.trim() !== ""
        ? Selection.Context.cases.GitRemote.make({ gitRemote: search.remote.trim() })
        : Selection.Context.cases.None.make({}),
  signals: contextSignalsOf(search),
});

/** The search's extra context signals that are valid; a hand-edited URL may hold others. */
export const contextSignalsOf = (search: ContextSearch): ReadonlyArray<ContextSignal.ContextSignal> =>
  ContextSignal.union(search.signals ?? []).filter(isContextSignal);

/** The clients of the person a selection is for: the signed-in user's own, or another member's. */
export const clientsOf = (user: string | undefined) =>
  Api.clientsOf(user === undefined ? undefined : Session.UserId.make(user));

const ContextForm = formSchema(
  {
    user: Schema.String,
    client: Schema.String,
    kind: Schema.Literals(["None", "Path", "GitRemote"]),
    value: Schema.String,
    signals: Schema.Array(Schema.String),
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
  client: search.client ?? "",
  kind: search.path !== undefined ? "Path" : search.remote !== undefined ? "GitRemote" : "None",
  value: search.path ?? search.remote ?? "",
  signals: contextSignalsOf(search),
});

const searchOf = (values: ContextValues): ContextSearch => ({
  user: values.user === "" ? undefined : values.user,
  client: values.client === "" ? undefined : values.client,
  path: values.kind === "Path" ? values.value.trim() : undefined,
  remote: values.kind === "GitRemote" ? values.value.trim() : undefined,
  signals: values.signals.length === 0 ? undefined : values.signals,
});

/** The client field, over the clients of the person picked. */
function ClientField({ user }: { readonly user: string }) {
  const clients = useQuery(clientsOf(user === "" ? undefined : user));
  const field = useFieldContext<string>();
  return (
    <FieldFrame label="Client">
      <ComboboxControl
        aria-label="Client"
        value={field.state.value}
        onValueChange={(value) => field.handleChange(value)}
        placeholder={clients.isPending ? "Loading clients…" : "Any client"}
        options={[
          { value: "", label: "Any client" },
          ...(clients.data ?? []).map((client) => ({ value: client.id, label: client.name })),
        ]}
      />
    </FieldFrame>
  );
}

/**
 * The context's extra signals: a harness (`harness:codex`) or any other. The client's own show first, locked: agx hub
 * adds them.
 */
function ContextSignalsField({ user, client }: { readonly user: string; readonly client: string }) {
  const clients = useQuery(clientsOf(user === "" ? undefined : user));
  const suggestions = useContextSignals();
  const field = useFieldContext<ReadonlyArray<string>>();
  const id = useId();
  const chosen = clients.data?.find((candidate) => candidate.id === client);
  return (
    <FieldFrame id={id} label="Signals">
      <TagInput
        id={id}
        value={field.state.value}
        suggestions={suggestions}
        fixed={chosen === undefined ? [] : ContextSignal.ofClient(chosen)}
        noun="signal"
        onBlur={field.handleBlur}
        onChange={(signals) => field.handleChange(signals)}
      />
    </FieldFrame>
  );
}

/**
 * Pick the client and context to resolve a selection for, and with `people` (owners and admins) the person;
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
  layout = "row",
}: {
  readonly search: ContextSearch;
  readonly onApply: (search: ContextSearch) => void;
  readonly submitLabel: string;
  /** The members whose selection may be explained, besides the signed-in user; the person field shows only with them. */
  readonly people?: ReadonlyArray<Organization.Member> | undefined;
  readonly me?: string | undefined;
  readonly className?: string | undefined;
  /** Fields side by side, or stacked for a narrow panel. */
  readonly layout?: "row" | "column";
}) {
  const form = useAppForm({
    defaultValues: valuesOf(search),
    validators: { onChange: ContextForm },
    onSubmit: ({ value }) => onApply(searchOf(value)),
  });
  return (
    <form className={className} noValidate onSubmit={submitHandler(form)}>
      <form.Subscribe selector={(state) => state.values.kind}>
        {(kind) => {
          const fields = (
            <>
              {people === undefined ? null : (
                <form.AppField name="user">
                  {(field) => (
                    <field.ComboboxField
                      label="Person"
                      onValueChange={() => form.setFieldValue("client", "")}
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
                {(user) => <form.AppField name="client">{() => <ClientField user={user} />}</form.AppField>}
              </form.Subscribe>
              <form.Subscribe selector={(state) => [state.values.user, state.values.client] as const}>
                {([user, client]) => (
                  <form.AppField name="signals">
                    {() => <ContextSignalsField user={user} client={client} />}
                  </form.AppField>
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
                  {layout === "column" ? (
                    <form.SubmitButton size="sm" variant="secondary" className="w-full">
                      {submitLabel}
                    </form.SubmitButton>
                  ) : (
                    <form.SubmitButton>{submitLabel}</form.SubmitButton>
                  )}
                </form.AppForm>
              </div>
            </>
          );
          return layout === "column" ? (
            <div
              className={cn(
                "grid gap-2",
                // Quiet controls for a side panel: borderless, filled, one size smaller.
                "[&_[data-slot=combobox-chips]]:min-h-7 [&_[data-slot=combobox-chips]]:border-transparent [&_[data-slot=combobox-chips]]:bg-muted/60 [&_[data-slot=combobox-chips]]:text-xs",
                "[&_[data-slot=combobox-trigger]]:h-7 [&_[data-slot=combobox-trigger]]:border-transparent [&_[data-slot=combobox-trigger]]:bg-muted/60 [&_[data-slot=combobox-trigger]]:text-xs",
                "[&_[data-slot=select-trigger]]:h-7 [&_[data-slot=select-trigger]]:border-transparent [&_[data-slot=select-trigger]]:bg-muted/60 [&_[data-slot=select-trigger]]:text-xs",
                "[&_[data-slot=input]]:h-7 [&_[data-slot=input]]:border-transparent [&_[data-slot=input]]:bg-muted/60 [&_[data-slot=input]]:text-xs",
              )}
            >
              {fields}
            </div>
          ) : (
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
              {fields}
            </FieldRow>
          );
        }}
      </form.Subscribe>
    </form>
  );
}

/** A key that changes with the search, for remounting the picker when the URL moves. */
export const contextKey = (search: ContextSearch): string =>
  [search.user ?? "", search.client ?? "", search.path ?? "", search.remote ?? "", ...(search.signals ?? [])].join(
    "\u0000",
  );
