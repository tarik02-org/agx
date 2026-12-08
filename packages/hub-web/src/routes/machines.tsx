import { ContextTag, Machine } from "@agx-hub/domain";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Monitor, Pencil, Plus, Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { formSchema, showOnField, useAppForm, submitHandler } from "#/components/form.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent } from "#/components/ui/card.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

const MachinesSearch = Schema.Struct({
  /** The new-machine dialog is open. */
  new: Schema.optional(Schema.Literal("machine")),
  /** The edit dialog (name and tags) of this machine is open. */
  edit: Schema.optional(Schema.String),
  /** The delete confirmation of this machine is open. */
  delete: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/machines")({
  head: () => ({ meta: [{ title: pageTitle("Machines") }] }),
  validateSearch: Schema.toStandardSchemaV1(MachinesSearch),
  component: Machines,
});

const isMachineName = Schema.is(Machine.MachineName);

const NameForm = formSchema({ name: Schema.String }, (value) => [
  [["name"], isMachineName(value.name.trim()), "Name it, in up to 100 characters"],
]);

const EditForm = formSchema({ name: Schema.String, tags: Schema.Array(Schema.String) }, (value) => [
  [["name"], isMachineName(value.name.trim()), "Name it, in up to 100 characters"],
]);

const serverFields = { MachineNameTaken: "name" } as const;

function Machines() {
  const machines = useQuery(Api.machines);
  const dialogs = useSearchDialogs(MachinesSearch);
  const search = dialogs.value;
  const close = dialogs.close;
  const openNew = () => dialogs.open({ new: "machine" });

  return (
    <>
      <PageHeader
        title="Machines"
        description="The hosts you run harnesses on. Every API token and OAuth grant is bound to one; deleting a machine revokes them. Each gives its connections the context tags machine:<name> and its own tags (work, server), so rules can turn things on per machine or for every machine with a tag."
      >
        <Button onClick={openNew}>
          <Plus />
          New machine
        </Button>
      </PageHeader>
      <LoadAlert query={machines} what="your machines" className="mb-4" />
      {machines.isPending ? <ListSkeleton /> : null}
      {machines.data?.length === 0 ? (
        <EmptyState
          icon={Monitor}
          title="No machines yet"
          description="Add one here, or when you create an API token or connect a harness."
        >
          <Button variant="outline" onClick={openNew}>
            <Plus />
            New machine
          </Button>
        </EmptyState>
      ) : null}
      <Card className={machines.data === undefined || machines.data.length === 0 ? "hidden" : "py-0"}>
        <CardContent className="divide-y px-0">
          {(machines.data ?? []).map((machine) => (
            <MachineRow
              key={machine.id}
              machine={machine}
              onEdit={() => dialogs.open({ edit: machine.id })}
              onDelete={() => dialogs.open({ delete: machine.id })}
            />
          ))}
        </CardContent>
      </Card>
      <RouteDialog value={search.new} onClose={close} className="sm:max-w-md">
        {() => <NewMachine onCreated={close} />}
      </RouteDialog>
      <RouteDialog value={search.edit} onClose={close} className="sm:max-w-md">
        {(id) => {
          const machine = machines.data?.find((candidate) => candidate.id === id);
          return machine === undefined ? (
            <>
              <DialogHeader>
                <DialogTitle>Edit machine</DialogTitle>
              </DialogHeader>
              <DialogBody>
                {machines.isPending ? (
                  <Loading />
                ) : machines.isError ? (
                  <LoadAlert query={machines} what="your machines" />
                ) : (
                  <ErrorAlert
                    error={new Machine.MachineNotFound({ machineId: id })}
                    title="Could not open the machine"
                  />
                )}
              </DialogBody>
            </>
          ) : (
            <EditMachine
              machine={machine}
              tagSuggestions={[...new Set((machines.data ?? []).flatMap((candidate) => candidate.tags))].toSorted()}
              onSaved={close}
            />
          );
        }}
      </RouteDialog>
      <ConfirmDialog
        value={machines.data?.find((machine) => machine.id === search.delete)}
        onClose={close}
        title={(machine) => `Delete ${machine.name}?`}
        description={() =>
          "Every API token and OAuth grant bound to it is revoked; harnesses using them lose access at once."
        }
        confirmLabel="Delete machine"
        pendingLabel="Deleting…"
        errorTitle={(machine) => `Could not delete ${machine.name}`}
        onConfirm={(machine) => Api.run((api) => api.machines.delete({ params: { machineId: machine.id } }))}
        // Its tokens, grants and the rule conditions naming it go with it.
        invalidates={[Api.keys.machines, Api.keys.tokens, Api.keys.rules, Api.keys.selection, Api.keys.contextTags]}
      />
    </>
  );
}

function EditMachine({
  machine,
  tagSuggestions,
  onSaved,
}: {
  readonly machine: Machine.Machine;
  readonly tagSuggestions: ReadonlyArray<string>;
  readonly onSaved: () => void;
}) {
  const update = useMutation({
    meta: {
      error: { title: "Could not save the machine", fields: serverFields },
      invalidates: [Api.keys.machines, Api.keys.contextTags, Api.keys.selection],
    },
    mutationFn: (payload: Machine.UpdateMachine) =>
      Api.run((api) => api.machines.update({ params: { machineId: machine.id }, payload })),
  });
  const form = useAppForm({
    defaultValues: { name: machine.name, tags: machine.tags },
    validators: { onChange: EditForm },
    onSubmit: ({ value, formApi }) =>
      update
        .mutateAsync({ name: value.name.trim(), tags: value.tags })
        .then(onSaved, showOnField(formApi, serverFields)),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>Edit {machine.name}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" maxLength={100} autoFocus />}
        </form.AppField>
        <form.Subscribe selector={(state) => state.values.name}>
          {(name) => (
            <form.AppField name="tags">
              {(field) => (
                <field.TagsField
                  suggestions={tagSuggestions}
                  fixed={ContextTag.ofMachine({ name, tags: [] })}
                  description="Connections from it carry these context tags, and its name as a machine: tag; rules can apply on every machine with a tag, such as work or server."
                />
              )}
            </form.AppField>
          )}
        </form.Subscribe>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Saving…">Save</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

function MachineRow({
  machine,
  onEdit,
  onDelete,
}: {
  readonly machine: Machine.Machine;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate font-medium">{machine.name}</span>
          {machine.tags.map((tag) => (
            <Badge key={tag} variant="secondary" className="font-mono">
              {tag}
            </Badge>
          ))}
        </div>
        <div className="text-xs text-muted-foreground">Added {formatDate(machine.createdAt)}</div>
      </div>
      <Button size="icon" variant="ghost" aria-label={`Edit ${machine.name}`} title="Edit" onClick={onEdit}>
        <Pencil />
      </Button>
      <Button size="icon" variant="ghost" aria-label={`Delete ${machine.name}`} title="Delete" onClick={onDelete}>
        <Trash2 />
      </Button>
    </div>
  );
}

/** A new machine, by name; its tags are set by editing it. */
function NewMachine({ onCreated }: { readonly onCreated: () => void }) {
  const create = useMutation({
    meta: {
      error: { title: "Could not add the machine", fields: serverFields },
      invalidates: [Api.keys.machines, Api.keys.contextTags],
    },
    mutationFn: (name: string) => Api.run((api) => api.machines.create({ payload: { name } })),
  });
  const form = useAppForm({
    defaultValues: { name: "" },
    validators: { onChange: NameForm },
    onSubmit: ({ value, formApi }) =>
      create.mutateAsync(value.name.trim()).then(onCreated, showOnField(formApi, serverFields)),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>New machine</DialogTitle>
        <DialogDescription>A host you run harnesses on; give it tags by editing it afterwards.</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" placeholder="e.g. Work laptop" maxLength={100} autoFocus />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Adding…">Add machine</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
