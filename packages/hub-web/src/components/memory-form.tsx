import * as Client from "@agx-hub/domain/Client";
import * as Memory from "@agx-hub/domain/Memory";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import * as Api from "#/api/Api.ts";
import * as Memories from "#/api/Memories.ts";
import { runtime } from "#/api/runtime.ts";
import type { Choice } from "#/components/choice.tsx";
import { filled, formSchema, showOnField, submitHandler, useAppForm } from "#/components/form.tsx";
import { DialogBody, DialogCancel, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

export const typeOptions: ReadonlyArray<Choice> = [
  { value: "user", label: "You", detail: "Who you are and what you prefer" },
  { value: "feedback", label: "Feedback", detail: "A correction, or a way of working you confirmed" },
  { value: "project", label: "Project", detail: "Ongoing work, goals and constraints" },
  { value: "reference", label: "Reference", detail: "Where to find something" },
];

export const scopeOptions: ReadonlyArray<Choice> = [
  { value: "global", label: "Everywhere", detail: "Every session of yours" },
  { value: "machine", label: "One client", detail: "Every session on it" },
  { value: "repo", label: "A Git repository", detail: "On every client, in any clone or worktree" },
  { value: "context", label: "A context", detail: "Wherever a named context matches, such as a few repositories" },
  { value: "project", label: "A directory", detail: "On one client, with everything below it" },
];

const isName = Schema.is(Memory.Name);
const isScope = Schema.is(Memory.Scope);
const isType = Schema.is(Memory.Type);

const MemoryForm = formSchema(
  {
    name: Schema.String,
    description: Schema.String,
    type: Schema.String,
    body: Schema.String,
    origin: Schema.String,
    scope: Schema.String,
    clientId: Schema.String,
    contextId: Schema.String,
    gitRemote: Schema.String,
    path: Schema.String,
    pinned: Schema.Boolean,
  },
  (value) => [
    [["name"], isName(value.name), "Use up to 64 lowercase letters and digits in words joined by hyphens"],
    [["description"], filled(value.description), "Say in a line what it is about"],
    [["body"], filled(value.body), "Write what to remember"],
    [["body"], value.body.length <= 8000, "Keep it under 8,000 characters"],
    [["origin"], value.origin.trim().length <= 1000, "Keep it under 1,000 characters"],
    [["clientId"], !needsClient(value.scope) || value.clientId !== "", "Choose the client"],
    [["contextId"], value.scope !== "context" || value.contextId !== "", "Choose the context"],
    [["gitRemote"], value.scope !== "repo" || filled(value.gitRemote), "Enter the Git remote"],
    [["path"], value.scope !== "project" || filled(value.path), "Enter the directory"],
  ],
);
type MemoryValues = typeof MemoryForm.Type;

const needsClient = (scope: string): boolean => scope === "machine" || scope === "project";

const valuesOf = (memory: Memory.Memory | undefined): MemoryValues => ({
  name: memory?.name ?? "",
  description: memory?.description ?? "",
  type: memory?.type ?? "feedback",
  body: memory?.body ?? "",
  origin: memory?.origin ?? "",
  scope: memory === undefined ? "global" : Memory.scopeOf(memory.place),
  clientId: memory === undefined ? "" : (Memory.clientOf(memory.place) ?? ""),
  contextId: memory !== undefined && Memory.Place.guards.Context(memory.place) ? memory.place.contextId : "",
  gitRemote: memory !== undefined && Memory.Place.guards.Repo(memory.place) ? memory.place.gitRemote : "",
  path: memory !== undefined && Memory.Place.guards.Project(memory.place) ? memory.place.path : "",
  pinned: memory?.pinned ?? false,
});

const placeOf = (value: MemoryValues): Memory.Place =>
  Match.value(isScope(value.scope) ? value.scope : "global").pipe(
    Match.when("global", () => Memory.Place.cases.Global.make({})),
    Match.when("machine", () => Memory.Place.cases.Machine.make({ clientId: Client.ClientId.make(value.clientId) })),
    Match.when("context", () =>
      Memory.Place.cases.Context.make({ contextId: NamedContext.ContextId.make(value.contextId) }),
    ),
    Match.when("repo", () => Memory.Place.cases.Repo.make({ gitRemote: value.gitRemote.trim() })),
    Match.when("project", () =>
      Memory.Place.cases.Project.make({ clientId: Client.ClientId.make(value.clientId), path: value.path.trim() }),
    ),
    Match.exhaustive,
  );

const serverFields = { MemoryNameTaken: "name" } as const;

/** A new memory (`memory` undefined), or one to change; another place moves it. */
export function MemoryEditor({
  memory,
  onSaved,
}: {
  readonly memory: Memory.Memory | undefined;
  readonly onSaved: () => void;
}) {
  const clients = useQuery(Api.clients);
  const me = useQuery(Api.me);
  const contexts = useQuery(Api.contexts);
  // An owner sees everyone's personal contexts, but keeps memories only for their own and the organization's.
  const usable = (contexts.data ?? []).filter(({ ownerId }) => ownerId === null || ownerId === me.data?.user.id);
  const save = useMutation({
    mutationFn: (value: MemoryValues) => {
      const payload = {
        name: value.name,
        description: value.description.trim(),
        type: isType(value.type) ? value.type : "feedback",
        body: value.body.trim(),
        origin: filled(value.origin) ? value.origin.trim() : null,
        place: placeOf(value),
        pinned: value.pinned,
      };
      return memory === undefined
        ? runtime.runPromise(Memories.create(payload))
        : runtime.runPromise(Memories.update(memory.id, { ...payload, version: memory.version }));
    },
    meta: { error: { title: "Could not save the memory", fields: serverFields }, invalidates: [Api.keys.memories] },
  });
  const form = useAppForm({
    defaultValues: valuesOf(memory),
    validators: { onChange: MemoryForm },
    onSubmit: ({ value, formApi }) => save.mutateAsync(value).then(onSaved, showOnField(formApi, serverFields)),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader description="Agents see its name and description in every session it applies to, and read the rest when they need it.">
        <DialogTitle>{memory === undefined ? "New memory" : `Edit ${memory.name}`}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => (
            <field.TextField
              label="Name"
              placeholder="e.g. test-database"
              maxLength={64}
              inputClassName="font-mono"
              autoFocus={memory === undefined}
            />
          )}
        </form.AppField>
        <form.AppField name="description">
          {(field) => (
            <field.TextField
              label="Description"
              placeholder="e.g. Integration tests need the database container running"
              maxLength={150}
            />
          )}
        </form.AppField>
        <div className="grid gap-4 sm:grid-cols-2">
          <form.AppField name="type">
            {(field) => <field.SelectField label="Type" options={typeOptions} />}
          </form.AppField>
          <form.AppField name="scope">
            {(field) => <field.SelectField label="Applies to" options={scopeOptions} />}
          </form.AppField>
        </div>
        <form.Subscribe selector={(state) => state.values.scope}>
          {(scope) => (
            <>
              {needsClient(scope) ? (
                <form.AppField name="clientId">
                  {(field) => (
                    <field.ComboboxField
                      label="Client"
                      placeholder="Choose a client"
                      searchPlaceholder="Search clients"
                      options={(clients.data ?? []).map((client) => ({ value: client.id, label: client.name }))}
                    />
                  )}
                </form.AppField>
              ) : null}
              {scope === "context" ? (
                <form.AppField name="contextId">
                  {(field) => (
                    <field.ComboboxField
                      label="Context"
                      placeholder="Choose a context"
                      searchPlaceholder="Search contexts"
                      empty="No context yet: make one on Rules & Contexts."
                      options={usable.map((context) => ({
                        value: context.id,
                        label: context.name,
                        detail: context.description === "" ? undefined : context.description,
                      }))}
                    />
                  )}
                </form.AppField>
              ) : null}
              {scope === "repo" ? (
                <form.AppField name="gitRemote">
                  {(field) => (
                    <field.TextField
                      label="Git remote"
                      placeholder="e.g. github.com/acme/api"
                      inputClassName="font-mono"
                    />
                  )}
                </form.AppField>
              ) : null}
              {scope === "project" ? (
                <form.AppField name="path">
                  {(field) => (
                    <field.TextField label="Directory" placeholder="e.g. /work/acme" inputClassName="font-mono" />
                  )}
                </form.AppField>
              ) : null}
            </>
          )}
        </form.Subscribe>
        <form.AppField name="body">
          {(field) => <field.MarkdownField label="Memory" editorClassName="h-48" />}
        </form.AppField>
        <form.AppField name="origin">
          {(field) => (
            <field.TextareaField
              label="Why it was saved"
              description="Your own words where you said it, else what the agent saw; as the agent gave it."
              rows={2}
            />
          )}
        </form.AppField>
        <form.AppField name="pinned">
          {(field) => (
            <field.SwitchField
              label="Pin to the catalog"
              description="Listed before the others of its scope, however long ago it was used."
            />
          )}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <DialogCancel />
        <form.AppForm>
          <form.SubmitButton pendingLabel="Saving…">{memory === undefined ? "Add memory" : "Save"}</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
