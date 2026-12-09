import * as Client from "@agx-hub/domain/Client";
import { useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useId } from "react";
import * as Api from "#/api/Api.ts";
import { LoadAlert } from "#/components/errors.tsx";
import { FieldFrame, useFieldContext, useFieldError } from "#/components/form.tsx";
import { FieldLabel, FieldLegend, FieldSet } from "#/components/ui/field.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Input } from "#/components/ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";

/** What the picker holds: a client the user has, or the name of one to create. */
export const ClientSelection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("existing"), clientId: Schema.toType(Client.ClientId) }),
  Schema.Struct({ kind: Schema.Literal("new"), name: Schema.String }),
]);
export type ClientSelection = typeof ClientSelection.Type;

/** Whether the selection names a client: an existing one, or a new one with a valid name. */
export const namesClient = (selection: ClientSelection): boolean => toChoice(selection) !== undefined;

export const clientMessage = "Name the new client (up to 100 characters)";

const isClientName = Schema.is(Client.ClientName);

export const emptySelection: ClientSelection = { kind: "new", name: "" };

/** The API's choice for a selection, or `undefined` while it names no client. */
export const toChoice = (selection: ClientSelection): Client.ClientChoice | undefined => {
  if (selection.kind === "existing") {
    return Client.ClientChoice.cases.Existing.make({ clientId: selection.clientId });
  }
  const name = selection.name.trim();
  return isClientName(name) ? Client.ClientChoice.cases.New.make({ name }) : undefined;
};

/** The radio value of the new-client choice; client IDs are never empty. */
const newClient = "";

/**
 * Pick one of the user's clients, or name a new one, as a form field holding a `ClientSelection`. A user without
 * clients only names one.
 */
export function ClientField() {
  const field = useFieldContext<ClientSelection>();
  const error = useFieldError(field);
  const clients = useQuery(Api.clients);
  const nameId = useId();
  const value = field.state.value;
  const existing = clients.data ?? [];
  const choose = (picked: string) => {
    const client = existing.find((candidate) => candidate.id === picked);
    field.handleChange(
      client === undefined
        ? { kind: "new", name: value.kind === "new" ? value.name : "" }
        : { kind: "existing", clientId: client.id },
    );
  };
  return (
    <FieldSet>
      <FieldLegend variant="label">Client</FieldLegend>
      <LoadAlert query={clients} what="your clients" />
      <RadioGroup value={value.kind === "existing" ? value.clientId : newClient} onValueChange={choose}>
        {existing.map((client) => (
          <FieldLabel key={client.id} className="w-full rounded-lg border px-3 py-2 has-data-checked:border-primary">
            <RadioGroupItem value={client.id} />
            {client.name}
            {client.manage ? (
              <Badge variant="outline" className="ml-auto">
                manages agx hub
              </Badge>
            ) : null}
          </FieldLabel>
        ))}
        <FieldLabel className="w-full rounded-lg border px-3 py-2 has-data-checked:border-primary">
          <RadioGroupItem value={newClient} />
          New client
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
