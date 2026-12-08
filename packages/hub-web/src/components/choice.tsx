/**
 * Picking one value from a list, over shadcn's Select (a short, fixed list) and Combobox (a list worth searching:
 * resources, people, machines, teams, credentials). Both take the same options: a string value, the label shown,
 * and an optional line under it. `""` is "nothing chosen" and shows the placeholder.
 */
import { Plus, Search } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "#/components/ui/combobox.tsx";
import { InputGroupAddon } from "#/components/ui/input-group.tsx";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "#/components/ui/select.tsx";
import { cn } from "#/lib/utils.ts";

export interface Choice {
  readonly value: string;
  readonly label: string;
  /** A second, quieter line: an ID, an email, what the choice means. */
  readonly detail?: string | undefined;
  /** A heading the choice is listed under; choices of a group must be adjacent. */
  readonly group?: string | undefined;
  readonly disabled?: boolean | undefined;
}

interface ControlProps {
  readonly id?: string | undefined;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly options: ReadonlyArray<Choice>;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly invalid?: boolean | undefined;
  readonly size?: "sm" | "default";
  readonly className?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
  readonly onBlur?: (() => void) | undefined;
}

const groupsOf = (options: ReadonlyArray<Choice>) => {
  const groups: Array<{ readonly label: string | undefined; readonly options: Array<Choice> }> = [];
  for (const option of options) {
    const last = groups.at(-1);
    if (last !== undefined && last.label === option.group) {
      last.options.push(option);
    } else {
      groups.push({ label: option.group, options: [option] });
    }
  }
  return groups;
};

function ChoiceText({ choice }: { readonly choice: Choice }) {
  return (
    <span className="grid min-w-0 text-left">
      <span className="truncate">{choice.label}</span>
      {choice.detail === undefined ? null : (
        <span className="truncate text-xs text-muted-foreground">{choice.detail}</span>
      )}
    </span>
  );
}

// Base UI keeps `null` for "nothing chosen", so a real option whose value is "" (such as "None") goes by a stand-in.
const emptyValue = "\u0000";
const encode = (raw: string) => (raw === "" ? emptyValue : raw);

/** A short, fixed list: shadcn's Select. */
export function SelectControl({
  id,
  value,
  onValueChange,
  options,
  placeholder = "Choose…",
  disabled,
  invalid = false,
  size = "default",
  className,
  onBlur,
  ...aria
}: ControlProps) {
  const labels = Object.fromEntries(options.map((option) => [encode(option.value), option.label]));
  const hasEmpty = options.some((option) => option.value === "");
  return (
    <Select
      items={labels}
      value={value === "" && !hasEmpty ? null : encode(value)}
      disabled={disabled}
      onValueChange={(next: string | null) => onValueChange(next === null || next === emptyValue ? "" : next)}
      onOpenChange={(open) => {
        if (!open) {
          onBlur?.();
        }
      }}
    >
      <SelectTrigger
        id={id}
        size={size}
        aria-invalid={invalid}
        aria-label={aria["aria-label"]}
        aria-describedby={aria["aria-describedby"]}
        className={cn("w-full min-w-0", className)}
      >
        <SelectValue placeholder={placeholder} className="min-w-0 truncate" />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} align="start">
        {groupsOf(options).map((group, index) => (
          <SelectGroup key={group.label ?? `group-${index}`}>
            {group.label === undefined ? null : <SelectLabel>{group.label}</SelectLabel>}
            {group.options.map((option) => (
              <SelectItem key={option.value} value={encode(option.value)} disabled={option.disabled}>
                <ChoiceText choice={option} />
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}

/** A row under a combobox's choices that does something instead of choosing: "Add credential…". */
/** The value of the action's item; option values are IDs and names, never this. */
const actionValue = "\u0000action";

export interface ChoiceAction {
  readonly label: string;
  readonly onSelect: () => void;
}

/**
 * A list worth searching: shadcn's Combobox, filtering by label and detail as one types. The trigger is a plain button
 * showing the choice, as a select's is; the search box is the popup's first row, never in the trigger. An `action`
 * is the popup's last row, below the choices: picking it closes the popup and runs it.
 */
export function ComboboxControl({
  id,
  value,
  onValueChange,
  options,
  placeholder = "Choose…",
  searchPlaceholder = "Search…",
  disabled,
  invalid = false,
  size = "default",
  className,
  onBlur,
  empty = "Nothing matches.",
  action,
  ...aria
}: ControlProps & {
  readonly searchPlaceholder?: string | undefined;
  readonly empty?: ReactNode;
  readonly action?: ChoiceAction | undefined;
}) {
  const [open, setOpen] = useState(false);
  const selected = options.find((option) => option.value === value) ?? null;
  // The action is the last item of its own group, so the arrow keys reach it like any option.
  const actionChoice: Choice | undefined =
    action === undefined ? undefined : { value: actionValue, label: action.label };
  const groups = [
    ...groupsOf(options).map((group, index) => ({
      value: group.label ?? `group-${index}`,
      label: group.label,
      items: group.options,
    })),
    ...(actionChoice === undefined ? [] : [{ value: actionValue, label: undefined, items: [actionChoice] }]),
  ];
  return (
    <Combobox<Choice>
      items={groups}
      value={selected}
      disabled={disabled}
      autoHighlight
      itemToStringLabel={(choice) => choice.label}
      isItemEqualToValue={(item, current) => item.value === current.value}
      filter={(choice, query) => {
        const needle = query.trim().toLowerCase();
        return (
          choice.value === actionValue ||
          needle === "" ||
          `${choice.label} ${choice.detail ?? ""}`.toLowerCase().includes(needle)
        );
      }}
      onValueChange={(next) => {
        if (next?.value === actionValue) {
          setOpen(false);
          action?.onSelect();
          return;
        }
        onValueChange(next?.value ?? "");
      }}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          onBlur?.();
        }
      }}
    >
      <ComboboxTrigger
        id={id}
        disabled={disabled}
        data-size={size}
        aria-invalid={invalid}
        aria-label={aria["aria-label"]}
        aria-describedby={aria["aria-describedby"]}
        className={cn(
          "flex w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent py-2 pr-2 pl-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-[size=default]:h-8 data-[size=sm]:h-7 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
          className,
        )}
      >
        <span className={cn("min-w-0 flex-1 truncate text-left", selected === null && "text-muted-foreground")}>
          {selected?.label ?? placeholder}
        </span>
      </ComboboxTrigger>
      <ComboboxContent className="min-w-64">
        <ComboboxInput placeholder={searchPlaceholder} aria-label={searchPlaceholder} showTrigger={false}>
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty>{empty}</ComboboxEmpty>
        <ComboboxList>
          {(group: (typeof groups)[number]) => (
            <ComboboxGroup
              key={group.value}
              items={group.items}
              className={group.value === actionValue ? "mt-1 border-t pt-1" : undefined}
            >
              {group.label === undefined ? null : <ComboboxLabel>{group.label}</ComboboxLabel>}
              <ComboboxCollection>
                {(option: Choice) =>
                  option.value === actionValue ? (
                    <ComboboxItem key={option.value} value={option} className="[&_svg]:text-muted-foreground">
                      <Plus />
                      {option.label}
                    </ComboboxItem>
                  ) : (
                    <ComboboxItem key={option.value} value={option} disabled={option.disabled}>
                      <ChoiceText choice={option} />
                    </ComboboxItem>
                  )
                }
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
