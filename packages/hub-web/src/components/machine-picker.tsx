import { Machine } from "@agx-hub/domain";
import { useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useId } from "react";
import * as Api from "#/api/Api.ts";
import { LoadAlert } from "#/components/errors.tsx";
import { FieldFrame, useFieldContext, useFieldError } from "#/components/form.tsx";
import { FieldLabel, FieldLegend, FieldSet } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";

/** What the picker holds: a machine the user has, or the name of one to create. */
export const MachineSelection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("existing"), machineId: Schema.toType(Machine.MachineId) }),
  Schema.Struct({ kind: Schema.Literal("new"), name: Schema.String }),
]);
export type MachineSelection = typeof MachineSelection.Type;

/** Whether the selection names a machine: an existing one, or a new one with a valid name. */
export const namesMachine = (selection: MachineSelection): boolean => toChoice(selection) !== undefined;

export const machineMessage = "Name the new machine (up to 100 characters)";

const isMachineName = Schema.is(Machine.MachineName);

export const emptySelection: MachineSelection = { kind: "new", name: "" };

/** The API's choice for a selection, or `undefined` while it names no machine. */
export const toChoice = (selection: MachineSelection): Machine.MachineChoice | undefined => {
  if (selection.kind === "existing") {
    return Machine.MachineChoice.cases.Existing.make({ machineId: selection.machineId });
  }
  const name = selection.name.trim();
  return isMachineName(name) ? Machine.MachineChoice.cases.New.make({ name }) : undefined;
};

/** The radio value of the new-machine choice; machine IDs are never empty. */
const newMachine = "";

/**
 * Pick one of the user's machines, or name a new one, as a form field holding a `MachineSelection`. A user without
 * machines only names one.
 */
export function MachineField() {
  const field = useFieldContext<MachineSelection>();
  const error = useFieldError(field);
  const machines = useQuery(Api.machines);
  const nameId = useId();
  const value = field.state.value;
  const existing = machines.data ?? [];
  const choose = (picked: string) => {
    const machine = existing.find((candidate) => candidate.id === picked);
    field.handleChange(
      machine === undefined
        ? { kind: "new", name: value.kind === "new" ? value.name : "" }
        : { kind: "existing", machineId: machine.id },
    );
  };
  return (
    <FieldSet>
      <FieldLegend variant="label">Machine</FieldLegend>
      <LoadAlert query={machines} what="your machines" />
      <RadioGroup value={value.kind === "existing" ? value.machineId : newMachine} onValueChange={choose}>
        {existing.map((machine) => (
          <FieldLabel key={machine.id} className="w-full rounded-lg border px-3 py-2 has-data-checked:border-primary">
            <RadioGroupItem value={machine.id} />
            {machine.name}
          </FieldLabel>
        ))}
        <FieldLabel className="w-full rounded-lg border px-3 py-2 has-data-checked:border-primary">
          <RadioGroupItem value={newMachine} />
          New machine
        </FieldLabel>
      </RadioGroup>
      {value.kind === "new" ? (
        <FieldFrame id={nameId} label="Name" error={error} className="pl-1">
          <Input
            id={nameId}
            placeholder="e.g. work-laptop"
            value={value.name}
            maxLength={100}
            aria-invalid={error !== undefined}
            aria-describedby={error === undefined ? undefined : `${nameId}-error`}
            onBlur={field.handleBlur}
            onChange={(event) => field.handleChange({ kind: "new", name: event.target.value })}
          />
        </FieldFrame>
      ) : null}
    </FieldSet>
  );
}
