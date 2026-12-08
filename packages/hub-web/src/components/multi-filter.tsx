/**
 * A filter of a list by one column, with several values at once: a small button naming the column and what is chosen,
 * opening a popup whose first row is the search box, then the values to check. Picking more values widens the filter
 * (any of them); the list's other filters narrow it.
 */
import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import { ListFilter, Search, X } from "lucide-react";
import { useState } from "react";
import type { Choice } from "#/components/choice.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "#/components/ui/combobox.tsx";
import { InputGroupAddon } from "#/components/ui/input-group.tsx";
import { cn } from "#/lib/utils.ts";

/** How many chosen values the button names before it counts the rest. */
const named = 2;

export function MultiFilter({
  label,
  options,
  value,
  onChange,
  searchPlaceholder = `Find a ${label.toLowerCase()}…`,
}: {
  /** The column, as the button shows it: `Server`. */
  readonly label: string;
  /** The values to choose from; chosen values missing from them (a shared link) are listed too. */
  readonly options: ReadonlyArray<Choice>;
  readonly value: ReadonlyArray<string>;
  readonly onChange: (value: ReadonlyArray<string>) => void;
  readonly searchPlaceholder?: string | undefined;
}) {
  const [query, setQuery] = useState("");
  const byValue = new Map(options.map((option) => [option.value, option]));
  const items = [...options.map((option) => option.value), ...value.filter((chosen) => !byValue.has(chosen))];
  const labelOf = (item: string) => byValue.get(item)?.label ?? item;
  const chosen = value.map(labelOf);

  return (
    <Combobox<string, true>
      multiple
      items={items}
      value={[...value]}
      inputValue={query}
      onInputValueChange={setQuery}
      itemToStringLabel={labelOf}
      filter={(item, typed) => {
        const needle = typed.trim().toLowerCase();
        const option = byValue.get(item);
        return needle === "" || `${labelOf(item)} ${option?.detail ?? ""}`.toLowerCase().includes(needle);
      }}
      onValueChange={(next) => onChange(next)}
      onOpenChange={(open) => {
        if (!open) {
          setQuery("");
        }
      }}
    >
      <ComboboxPrimitive.Trigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn("max-w-72 font-normal", value.length === 0 ? "border-dashed text-muted-foreground" : "")}
          />
        }
      >
        <ListFilter />
        <span>{label}</span>
        {value.length === 0 ? null : (
          <>
            <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden />
            <span className="min-w-0 truncate font-medium">
              {chosen.length <= named
                ? chosen.join(", ")
                : `${chosen.slice(0, named - 1).join(", ")} +${chosen.length - named + 1}`}
            </span>
          </>
        )}
      </ComboboxPrimitive.Trigger>
      <ComboboxContent className="w-72">
        <ComboboxInput placeholder={searchPlaceholder} aria-label={searchPlaceholder} showTrigger={false}>
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty>Nothing matches.</ComboboxEmpty>
        <ComboboxList>
          {(item: string) => {
            const option = byValue.get(item);
            return (
              <ComboboxItem key={item} value={item}>
                <span className="grid min-w-0">
                  <span className="truncate">{labelOf(item)}</span>
                  {option?.detail === undefined ? null : (
                    <span className="truncate text-xs text-muted-foreground">{option.detail}</span>
                  )}
                </span>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
        {value.length === 0 ? null : (
          <div className="border-t p-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full justify-start text-muted-foreground"
              onClick={() => onChange([])}
            >
              <X />
              Clear {label.toLowerCase()}
            </Button>
          </div>
        )}
      </ComboboxContent>
    </Combobox>
  );
}
