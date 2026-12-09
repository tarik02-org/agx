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
import { cn } from "#/lib/utils.ts";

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
    Tag: ({ tag }) => `Everything tagged ${tag}: ${names.tagCount(tag)} now, and whatever gets the tag later`,
  });

/** A chip's text: the item, and a resource's connection when it is not the default. */
const chipText = (item: Bundle.Item, names: Names): string =>
  Bundle.Item.guards.Resource(item) && item.connection !== undefined
    ? `${itemText(item, names)} @${item.connection}`
    : itemText(item, names);

/**
 * The items of a rule (`connections`: a server may be named once per connection of the user's) or a bundle, as a
 * field of the form; `exclude` leaves out items by key (a bundle cannot hold itself). `personalOf` is whose personal
 * resources it offers, for a rule: `null` (org and team rules) none, a user ID (a person's rule) theirs.
 */
export function ItemsField({
  names,
  label,
  description,
  connections = false,
  exclude = [],
  personalOf,
  addLabel = "Add",
}: {
  readonly names: Names;
  readonly label: string;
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
  const chosen = field.state.value;
  const all = [...chosen, ...offered(names, connections ? (servers.data ?? []) : undefined, personalOf)];
  const byKey = new Map(all.map((item) => [targetKey(item), item]));
  const keys = [...byKey.keys()].filter((key) => !exclude.includes(key));
  return (
    <FieldFrame id={id} label={label} description={description} error={error}>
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
          field.handleChange(next.flatMap((key) => byKey.get(key) ?? []));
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
          <ComboboxInput
            placeholder="Search resources, bundles and tags…"
            aria-label="Search resources, bundles and tags"
            showTrigger={false}
          >
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
          </ComboboxInput>
          <ComboboxEmpty>No resource, bundle or tag matches.</ComboboxEmpty>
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
