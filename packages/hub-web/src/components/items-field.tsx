/**
 * What a rule or a bundle names, edited in one box: each resource, bundle or tag a chip with its ×, then an add button.
 * The button opens a popup whose first row is the search box, listing what exists; for a rule, an MCP server the user
 * has several connections to is listed once per connection. The box itself has no text input.
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import { useId, useState } from "react";
import * as Api from "#/api/Api.ts";
import { itemChoices, itemText, kindLabels, targetKey } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { connectionChoices, withConnection } from "#/components/connection-picker.tsx";
import { FieldFrame, useFieldContext, useFieldError } from "#/components/form.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "#/components/ui/combobox.tsx";
import { InputGroupAddon } from "#/components/ui/input-group.tsx";
import { cn } from "cn";

/**
 * What the popup offers: every item, and with `servers` each server again for each of the user's other connections.
 * With `personalOf`, of the personal resources only that person's (`null`: none).
 */
const offered = (
  names: Names,
  servers: ReadonlyArray<Credential.ServerConnections> | undefined,
  personalOf: string | null | undefined,
) =>
  itemChoices(
    personalOf === undefined
      ? names.resources
      : names.resources.filter((resource) => resource.ownerId === null || resource.ownerId === personalOf),
    names.bundles,
  ).flatMap((item) =>
    servers === undefined
      ? [item]
      : connectionChoices(item, servers).length === 0
        ? [item]
        : connectionChoices(item, servers).map((choice) => withConnection(item, choice.value)),
  );

/** A short line under an item in the popup: what kind it is and its ID. */
const detailOf = (item: Bundle.Item, names: Names): string =>
  Bundle.Item.match(item, {
    Resource: (ref) => {
      const resource = names.resources.find((candidate) => candidate.id === ref.resourceId);
      const kind = resource === undefined ? "Missing" : kindLabels[Resource.kindOf(resource.spec)];
      return `${kind} · ${ref.resourceId}${ref.connection === undefined ? "" : ` · connection ${ref.connection}`}`;
    },
    Bundle: (ref) => `Bundle · ${ref.bundleId}`,
    Label: ({ label }) => `Everything labeled ${label}: ${names.labelCount(label)} now, and whatever gets it later`,
  });

/** A chip's text: the item, and a resource's connection when it is not the default. */
const chipText = (item: Bundle.Item, names: Names): string =>
  Bundle.Item.guards.Resource(item) && item.connection !== undefined
    ? `${itemText(item, names)} @${item.connection}`
    : itemText(item, names);

/** What kind of target an item is, as a rule's fields group them: a resource's kind, a bundle, a label, or missing. */
export type TargetKind = Resource.ResourceKind | "bundle" | "label" | "missing";

/** The kind of a target; a resource nobody can see (deleted, or another's) is `missing`. */
export const targetKindOf = (item: Bundle.Item, names: Names): TargetKind =>
  Bundle.Item.match(item, {
    Resource: (ref) => {
      const resource = names.resources.find((candidate) => candidate.id === ref.resourceId);
      return resource === undefined ? "missing" : Resource.kindOf(resource.spec);
    },
    Bundle: () => "bundle" as const,
    Label: () => "label" as const,
  });

/**
 * The items of a rule (`connections`: a server may be named once per connection of the user's) or a bundle, as a
 * field of the form; `exclude` leaves out items by key (a bundle cannot hold itself). `personalOf` is whose personal
 * resources it offers, for a rule: `null` (org and team rules) none, a user ID (a person's rule) theirs. With `kind`
 * it shows and offers only targets of that kind and keeps the field's others as they are, so several such fields
 * edit one list, each its kind; `showError: false` leaves the field's error to be shown once elsewhere.
 */
export function ItemsField({
  names,
  label,
  description,
  connections = false,
  exclude = [],
  personalOf,
  addLabel = "Add",
  kind,
  searchLabel = "Search resources, bundles and labels",
  emptyLabel = "No resource, bundle or label matches.",
  showError = true,
}: {
  readonly kind?: TargetKind | undefined;
  readonly searchLabel?: string | undefined;
  readonly emptyLabel?: string | undefined;
  readonly showError?: boolean | undefined;
  readonly names: Names;
  /** Absent where the field is named around it (a rule's action row). */
  readonly label?: string | undefined;
  readonly description?: string | undefined;
  readonly personalOf?: string | null | undefined;
  readonly connections?: boolean | undefined;
  readonly exclude?: ReadonlyArray<string> | undefined;
  readonly addLabel?: string | undefined;
}) {
  const field = useFieldContext<Array<Bundle.Item>>();
  const error = useFieldError(field);
  const id = useId();
  const servers = useQuery({ ...Api.connections, enabled: connections });
  const [query, setQuery] = useState("");
  const ofKind = (item: Bundle.Item) => kind === undefined || targetKindOf(item, names) === kind;
  const everything = field.state.value;
  const chosen = everything.filter(ofKind);
  const all = [...chosen, ...offered(names, connections ? (servers.data ?? []) : undefined, personalOf)].filter(ofKind);
  const byKey = new Map(all.map((item) => [targetKey(item), item]));
  const keys = [...byKey.keys()].filter((key) => !exclude.includes(key));
  return (
    <FieldFrame id={id} label={label} description={description} error={showError ? error : undefined}>
      <Combobox<string, true>
        multiple
        items={keys}
        value={chosen.map(targetKey)}
        inputValue={query}
        autoHighlight
        onInputValueChange={setQuery}
        itemToStringLabel={(key) => {
          const item = byKey.get(key);
          return item === undefined ? key : chipText(item, names);
        }}
        onValueChange={(next) => {
          field.handleChange([
            ...everything.filter((item) => !ofKind(item)),
            ...next.flatMap((key) => byKey.get(key) ?? []),
          ]);
          setQuery("");
        }}
        onOpenChange={(open) => {
          if (!open) {
            setQuery("");
            field.handleBlur();
          }
        }}
      >
        <ComboboxChips aria-invalid={error !== undefined} className={cn("min-h-8")}>
          {chosen.map((item) => (
            <ComboboxChip key={targetKey(item)} aria-label={chipText(item, names)} className="max-w-64 font-normal">
              <span className="truncate">{chipText(item, names)}</span>
            </ComboboxChip>
          ))}
          {/* The primitive trigger: shadcn's adds a select's chevron, and this is a button that adds. */}
          <ComboboxPrimitive.Trigger
            id={id}
            aria-describedby={error === undefined ? undefined : `${id}-error`}
            render={<Button type="button" variant="ghost" size="xs" className="text-muted-foreground" />}
          >
            <Plus />
            {addLabel}
          </ComboboxPrimitive.Trigger>
        </ComboboxChips>
        <ComboboxContent className="w-80">
          <ComboboxInput placeholder={`${searchLabel}…`} aria-label={searchLabel} showTrigger={false}>
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
          </ComboboxInput>
          <ComboboxEmpty>{emptyLabel}</ComboboxEmpty>
          <ComboboxList>
            {(key: string) => {
              const item = byKey.get(key);
              return item === undefined ? null : (
                <ComboboxItem key={key} value={key}>
                  <span className="grid min-w-0">
                    <span className="truncate">{chipText(item, names)}</span>
                    <span className="truncate text-xs text-muted-foreground">{detailOf(item, names)}</span>
                  </span>
                </ComboboxItem>
              );
            }}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </FieldFrame>
  );
}
