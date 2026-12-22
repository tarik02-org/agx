/**
 * Dialogs for creating, editing and deleting Named Contexts: reusable places defined as an OR of match clauses
 * (each clause an AND of paths, Git remotes, and context signals).
 */
import * as NamedContext from "@agx-hub/domain/NamedContext";
import { useMutation } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Contexts from "#/api/Contexts.ts";
import { runtime } from "#/api/runtime.ts";
import { signalGroupsHint, useManages, useTeamMode } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import {
  filled,
  formSchema,
  listValues,
  showOnField,
  submitHandler,
  useAppForm,
  useFieldContext,
  useFieldError,
} from "#/components/form.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DialogBody, DialogCancel, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { FieldError } from "#/components/ui/field.tsx";

export const ContextDialogSearch = Schema.Struct({
  context: Schema.optional(Schema.String),
  deleteContext: Schema.optional(Schema.String),
});

export const useContextDialogs = () => useSearchDialogs(ContextDialogSearch);
type ContextDialogs = ReturnType<typeof useContextDialogs>;

const ClauseValue = Schema.Struct({
  paths: Schema.mutable(Schema.Array(Schema.String)),
  remotes: Schema.mutable(Schema.Array(Schema.String)),
  signals: Schema.Array(Schema.String),
});

const ContextValues = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  personal: Schema.Boolean,
  clauses: Schema.mutable(Schema.Array(ClauseValue)),
});
type ContextValues = typeof ContextValues.Type;

const isSlug = Schema.is(NamedContext.ContextId);

const clauseNonEmpty = (clause: typeof ClauseValue.Type): boolean =>
  listValues(clause.paths).length > 0 || listValues(clause.remotes).length > 0 || clause.signals.length > 0;

const ContextForm = formSchema(ContextValues.fields, (value) => [
  [["name"], filled(value.name), "Give the context a name"],
  [["id"], isSlug(value.id), "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit"],
  [["clauses"], value.clauses.length > 0, "Add at least one match clause"],
  ...value.clauses.map(
    (clause, index) =>
      [
        ["clauses", index],
        clauseNonEmpty(clause),
        "Add at least one path, repository, or signal to this clause",
      ] as const,
  ),
]);

const emptyClause = (): typeof ClauseValue.Type => ({ paths: [], remotes: [], signals: [] });

const valuesOf = (context: NamedContext.NamedContext | undefined, defaultPersonal: boolean): ContextValues =>
  context === undefined
    ? { id: "", name: "", description: "", personal: defaultPersonal, clauses: [emptyClause()] }
    : {
        id: context.id,
        name: context.name,
        description: context.description,
        personal: context.ownerId !== null,
        clauses:
          context.clauses.length === 0
            ? [emptyClause()]
            : context.clauses.map((clause) => ({
                paths: [...(clause.path ?? [])],
                remotes: [...(clause.gitRemote ?? [])],
                signals: [...(clause.signals ?? [])],
              })),
      };

const clausesOf = (clauses: ReadonlyArray<typeof ClauseValue.Type>): ReadonlyArray<NamedContext.MatchClause> =>
  clauses.map((clause) =>
    NamedContext.clauseOf({
      path: listValues(clause.paths),
      gitRemote: listValues(clause.remotes),
      signals: clause.signals,
    }),
  );

const serverFields = { NamedContextIdTaken: "id" } as const;

export function ContextEditor({
  context,
  names,
  onSaved,
}: {
  readonly context: NamedContext.NamedContext | undefined;
  readonly names: Names;
  readonly onSaved: () => void;
}) {
  const manages = useManages();
  const teamMode = useTeamMode();
  const takenIds = useMemo(
    () => new Set(names.contexts.filter((c) => c.id !== context?.id).map((c) => c.id)),
    [names.contexts, context?.id],
  );
  const save = useMutation({
    mutationFn: (value: ContextValues) => {
      const clauses = clausesOf(value.clauses);
      return context === undefined
        ? runtime.runPromise(
            Contexts.create({
              id: NamedContext.ContextId.make(value.id.trim()),
              name: value.name.trim(),
              description: value.description.trim(),
              clauses,
              personal: !manages || !teamMode ? true : value.personal,
            }),
          )
        : runtime.runPromise(
            Contexts.update(context.id, {
              name: value.name.trim(),
              description: value.description.trim(),
              clauses,
            }),
          );
    },
    meta: {
      error: {
        title: context === undefined ? "Could not create the context" : "Could not save the context",
        fields: serverFields,
      },
      invalidates: Api.contextChanges,
    },
  });
  const [defaultValues] = useState(() => valuesOf(context, !manages || !teamMode));
  const form = useAppForm({
    defaultValues,
    validators: { onChange: ContextForm },
    onSubmit: ({ value, formApi }) => save.mutateAsync(value).then(onSaved, showOnField(formApi, serverFields)),
  });

  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader description="A named place your rules can target. A session matches the context if any clause holds (all conditions inside one clause must hold).">
        <DialogTitle>{context === undefined ? "New context" : `Edit ${context.name}`}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div className="grid gap-4 sm:grid-cols-2">
          <form.AppField name="name">
            {(field) => (
              <field.TextField
                label="Name"
                placeholder="e.g. Work · Acme"
                maxLength={120}
                autoFocus={context === undefined}
              />
            )}
          </form.AppField>
          <form.Subscribe selector={(state) => state.values.name}>
            {(name) => (
              <form.AppField name="id">
                {(field) => <field.SlugField from={name} taken={takenIds} saved={context !== undefined} />}
              </form.AppField>
            )}
          </form.Subscribe>
        </div>
        <form.AppField name="description">
          {(field) => (
            <field.TextField label="Description" placeholder="When this context applies (optional)" maxLength={500} />
          )}
        </form.AppField>
        {context === undefined && teamMode && manages ? (
          <form.AppField name="personal">
            {(field) => (
              <field.SwitchField
                label="Personal context"
                description="Only visible to you. Turn off to share this context with the whole organization."
              />
            )}
          </form.AppField>
        ) : null}
        <form.AppField name="clauses" mode="array">
          {(clausesField) => (
            <div className="grid gap-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-sm font-medium">Match clauses</h3>
                  <InfoTip label="About match clauses">
                    Matches if any clause holds. Inside a clause, every filled condition must match.
                  </InfoTip>
                </div>
                <Button type="button" size="sm" variant="outline" onClick={() => clausesField.pushValue(emptyClause())}>
                  <Plus />
                  Add OR clause
                </Button>
              </div>
              {clausesField.state.value.map((_, index) => (
                <div key={index} className="grid gap-3 rounded-lg border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {index === 0 ? "Clause 1" : `OR Clause ${index + 1}`}
                    </span>
                    {clausesField.state.value.length > 1 ? (
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`Remove clause ${index + 1}`}
                        onClick={() => clausesField.removeValue(index)}
                      >
                        <Trash2 />
                      </Button>
                    ) : null}
                  </div>
                  <div className="grid gap-3">
                    <form.AppField name={`clauses[${index}].paths`}>
                      {(field) => (
                        <field.ListField
                          label="Paths"
                          itemLabel="Path glob"
                          addLabel="Add path"
                          placeholder="/work/acme/**"
                          maxLength={4000}
                        />
                      )}
                    </form.AppField>
                    <form.AppField name={`clauses[${index}].remotes`}>
                      {(field) => (
                        <field.ListField
                          label="Git repositories"
                          itemLabel="Remote glob"
                          addLabel="Add repository"
                          placeholder="github.com/acme/**"
                          maxLength={4000}
                        />
                      )}
                    </form.AppField>
                  </div>
                  <form.AppField name={`clauses[${index}].signals`}>
                    {(field) => (
                      <field.TagsField
                        label="Signals"
                        noun="signal"
                        suggestions={names.contextSignals}
                        description={signalGroupsHint}
                      />
                    )}
                  </form.AppField>
                  <form.AppField name={`clauses[${index}]`}>{() => <ClauseError />}</form.AppField>
                </div>
              ))}
            </div>
          )}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <DialogCancel />
        <form.AppForm>
          <form.SubmitButton pendingLabel={context === undefined ? "Creating…" : "Saving…"}>
            {context === undefined ? "Create context" : "Save"}
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

function ClauseError() {
  const field = useFieldContext<unknown>();
  const error = useFieldError(field);
  return error === undefined ? null : <FieldError className="text-xs">{error}</FieldError>;
}

export function ContextDialog({ dialogs, names }: { readonly dialogs: ContextDialogs; readonly names: Names }) {
  const { context: value, deleteContext } = dialogs.value;
  const shown = value === "new" ? value : names.contexts.find((candidate) => candidate.id === value)?.id;
  return (
    <>
      <RouteDialog value={shown} onClose={dialogs.close} className="sm:max-w-2xl">
        {(id) => (
          <ContextEditor
            key={id}
            context={names.contexts.find((candidate) => candidate.id === id)}
            names={names}
            onSaved={dialogs.close}
          />
        )}
      </RouteDialog>
      <ConfirmDialog
        value={names.contexts.find((candidate) => candidate.id === deleteContext)}
        onClose={dialogs.close}
        title={(ctx) => `Delete context "${ctx.name}"?`}
        description={() =>
          "Only contexts not used by any rule can be deleted. Reassign or delete its rules first if needed."
        }
        confirmLabel="Delete context"
        pendingLabel="Deleting…"
        errorTitle={(ctx) => `Could not delete ${ctx.name}`}
        onConfirm={(ctx) => runtime.runPromise(Contexts.remove(ctx.id))}
        invalidates={Api.contextChanges}
      />
    </>
  );
}
