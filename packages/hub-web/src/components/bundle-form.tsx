/**
 * A bundle's name, ID, description and items: the new-bundle dialog on the Bundles page, and the Details tab of a
 * bundle's page.
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import * as Bundles from "#/api/Bundles.ts";
import { runtime } from "#/api/runtime.ts";
import { useManages, useTeamMode } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { filled, formSchema, showOnField, submitHandler, useAppForm } from "#/components/form.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { ItemsField, targetKindOf } from "#/components/items-field.tsx";
import type { TargetKind } from "#/components/items-field.tsx";
import { DialogBody, DialogCancel, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

const isSlug = Schema.is(Resource.Slug);

const BundleValues = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  personal: Schema.Boolean,
  // mutable: TanStack Form only offers array helpers (push, move, remove) over mutable arrays
  items: Schema.mutable(Schema.Array(Schema.toType(Bundle.Item))),
});
type BundleValues = typeof BundleValues.Type;

const BundleRules = formSchema(BundleValues.fields, (value) => [
  [["name"], filled(value.name), "Give it a name"],
  [["id"], isSlug(value.id), "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit"],
]);

const serverFields = { BundleIdTaken: "id" } as const;

const bundleItemKinds: ReadonlyArray<{
  readonly kind: Exclude<TargetKind, "missing">;
  readonly label: string;
  readonly addLabel: string;
  readonly searchLabel: string;
  readonly emptyLabel: string;
}> = [
  {
    kind: "mcp_server",
    label: "MCP servers",
    addLabel: "Add server",
    searchLabel: "Search MCP servers",
    emptyLabel: "No MCP server matches.",
  },
  {
    kind: "skill",
    label: "Skills",
    addLabel: "Add skill",
    searchLabel: "Search skills",
    emptyLabel: "No skill matches.",
  },
  {
    kind: "instructions",
    label: "Instructions",
    addLabel: "Add instructions",
    searchLabel: "Search instructions",
    emptyLabel: "No instructions match.",
  },
  {
    kind: "prompt",
    label: "Prompts",
    addLabel: "Add prompt",
    searchLabel: "Search prompts",
    emptyLabel: "No prompt matches.",
  },
  {
    kind: "memory",
    label: "Memory",
    addLabel: "Add memory",
    searchLabel: "Search memory",
    emptyLabel: "Memory is not set up yet.",
  },
  {
    kind: "bundle",
    label: "Bundles",
    addLabel: "Add bundle",
    searchLabel: "Search bundles",
    emptyLabel: "No bundle matches.",
  },
  {
    kind: "label",
    label: "Labels",
    addLabel: "Add label",
    searchLabel: "Search resource labels",
    emptyLabel: "No label matches.",
  },
];

/** What a change to a bundle affects: the bundles, the rules' view of them, and every selection through them. */
const bundleChanges = [Api.keys.bundles, Api.keys.selection];

/** A new bundle (`bundle` undefined) or an existing one; in the new-bundle dialog its body and footer are the dialog's. */
export function BundleForm({
  bundle,
  names,
  inDialog = false,
  editable = true,
  onSaved,
}: {
  readonly bundle: Bundle.Bundle | undefined;
  readonly names: Names;
  readonly inDialog?: boolean | undefined;
  /** Members see a bundle's details without changing them. */
  readonly editable?: boolean | undefined;
  readonly onSaved: (saved: Bundle.Bundle) => void;
}) {
  const bundles = useQuery(Api.bundles);
  const me = useQuery(Api.me);
  const manages = useManages();
  const teamMode = useTeamMode();
  const takenIds = useMemo(() => new Set((bundles.data ?? []).map((candidate) => candidate.id)), [bundles.data]);
  const save = useMutation({
    meta: { error: { title: "Could not save the bundle", fields: serverFields }, invalidates: bundleChanges },
    mutationFn: (values: BundleValues) => {
      const update = { name: values.name.trim(), description: values.description.trim(), items: values.items };
      return bundle === undefined
        ? runtime.runPromise(
            Bundles.create({
              ...update,
              id: Bundle.BundleId.make(values.id),
              personal: !manages || !teamMode ? true : values.personal,
            }),
          )
        : runtime.runPromise(Bundles.update(bundle.id, update));
    },
  });
  const [defaultValues] = useState<BundleValues>(() =>
    bundle === undefined
      ? { id: "", name: "", description: "", personal: !manages || !teamMode, items: [] }
      : {
          id: bundle.id,
          name: bundle.name,
          description: bundle.description,
          personal: bundle.ownerId !== null,
          items: [...bundle.items],
        },
  );
  const form = useAppForm({
    defaultValues,
    validators: { onChange: BundleRules },
    onSubmit: ({ value, formApi }) => save.mutateAsync(value).then(onSaved, showOnField(formApi, serverFields)),
  });
  // A bundle cannot hold itself; the server also refuses longer cycles.
  const exclude = bundle === undefined ? [] : [`bundle:${bundle.id}`];

  const fields = (
    <fieldset disabled={!editable} className="contents">
      <div className="grid gap-4 sm:grid-cols-2">
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" maxLength={200} autoFocus={bundle === undefined} />}
        </form.AppField>
        <form.Subscribe selector={(state) => state.values.name}>
          {(name) => (
            <form.AppField name="id">
              {(field) => <field.SlugField from={name} taken={takenIds} saved={bundle !== undefined} />}
            </form.AppField>
          )}
        </form.Subscribe>
      </div>
      <form.AppField name="description">
        {(field) => <field.TextareaField label="Description" maxLength={2000} />}
      </form.AppField>
      {bundle === undefined && teamMode && manages ? (
        <form.AppField name="personal">
          {(field) => (
            <field.SwitchField
              label="Personal bundle"
              description="Only visible to you; can include your personal resources."
            />
          )}
        </form.AppField>
      ) : null}
      <form.Subscribe selector={(state) => [state.values.personal, state.values.items] as const}>
        {([personal, items]) => {
          const personalOf = personal ? (me.data?.user.id ?? null) : null;
          const hasMissing = items.some((item) => targetKindOf(item, names) === "missing");
          return (
            <form.AppField name="items">
              {() => (
                <div className="grid gap-3">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-sm font-medium">Items</h3>
                    <InfoTip label="About bundle items">
                      Resources, other bundles and labels; a label reaches everything with it, also what gets it later.
                    </InfoTip>
                  </div>
                  {bundleItemKinds.map((section) => (
                    <ItemsField
                      key={section.kind}
                      names={names}
                      kind={section.kind}
                      label={section.label}
                      addLabel={section.addLabel}
                      searchLabel={section.searchLabel}
                      emptyLabel={section.emptyLabel}
                      connections={section.kind === "mcp_server" && personal}
                      personalOf={personalOf}
                      exclude={exclude}
                      showError={false}
                    />
                  ))}
                  {hasMissing ? (
                    <ItemsField
                      names={names}
                      kind="missing"
                      label="Missing"
                      addLabel="Add"
                      searchLabel="Search"
                      emptyLabel="Gone, or not yours to see."
                      personalOf={personalOf}
                      exclude={exclude}
                      showError={false}
                    />
                  ) : null}
                </div>
              )}
            </form.AppField>
          );
        }}
      </form.Subscribe>
    </fieldset>
  );
  const submit: ReactNode = editable ? (
    <form.AppForm>
      <form.SubmitButton pendingLabel="Saving…">{bundle === undefined ? "Create" : "Save"}</form.SubmitButton>
    </form.AppForm>
  ) : null;

  return inDialog ? (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>{bundle === undefined ? "New bundle" : `Edit ${bundle.name}`}</DialogTitle>
      </DialogHeader>
      <DialogBody>{fields}</DialogBody>
      <DialogFooter>
        <DialogCancel />
        {submit}
      </DialogFooter>
    </form>
  ) : (
    <form className="grid gap-4" noValidate onSubmit={submitHandler(form)}>
      {fields}
      {submit === null ? null : <div className="flex justify-end">{submit}</div>}
    </form>
  );
}

/** Deleting a bundle drops it from other bundles and from the rules that name it. */
export const bundleDeleted = [Api.keys.bundles, Api.keys.rules, Api.keys.selection];
