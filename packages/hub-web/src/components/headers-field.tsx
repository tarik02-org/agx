import * as Credential from "@agx-hub/domain/Credential";
import * as Schema from "effect/Schema";
import { Plus, Trash2 } from "lucide-react";
import { FieldFrame, useFieldContext, useFieldError } from "#/components/form.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";

/** One header as edited; rows without a name are left out. */
export const HeaderRows = Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })));
type HeaderRow = (typeof HeaderRows.Type)[number];

export const blankHeaders: Array<HeaderRow> = [{ name: "", value: "" }];

export const headersOf = (rows: ReadonlyArray<HeaderRow>): Record<string, string> =>
  Object.fromEntries(rows.flatMap((row) => (row.name.trim() === "" ? [] : [[row.name.trim(), row.value] as const])));

const isHeaderName = Schema.is(Credential.HeaderName);

/** What is wrong with the rows, if anything: no header at all, a bad name, or a named header without a value. */
export const headersProblem = (rows: ReadonlyArray<HeaderRow>): string | undefined => {
  const named = rows.filter((row) => row.name.trim() !== "");
  const badName = named.find((row) => !isHeaderName(row.name.trim()));
  const empty = named.find((row) => row.value === "");
  return named.length === 0
    ? "Add at least one header"
    : badName !== undefined
      ? `${badName.name.trim()} is not a valid HTTP header name`
      : empty !== undefined
        ? `Give ${empty.name.trim()} a value`
        : undefined;
};

/** A list of header names and secret values, as one form field (`Array<HeaderRow>`). */
export function HeadersField({ label = "Headers" }: { readonly label?: string }) {
  const field = useFieldContext<Array<HeaderRow>>();
  const error = useFieldError(field);
  const rows = field.state.value;
  const set = (index: number, row: HeaderRow) =>
    field.handleChange(rows.map((current, i) => (i === index ? row : current)));
  return (
    <FieldFrame label={label} error={error}>
      <div className="grid gap-2">
        {rows.map((row, index) => (
          // Rows have no identity besides their place
          <div key={index} className="flex gap-2">
            <Input
              aria-label="Header name"
              className="w-48 font-mono"
              aria-invalid={error !== undefined && row.name.trim() === ""}
              placeholder="X-Api-Key"
              value={row.name}
              onBlur={field.handleBlur}
              onChange={(event) => set(index, { ...row, name: event.target.value })}
            />
            <Input
              aria-label="Header value"
              type="password"
              autoComplete="off"
              className="flex-1 font-mono"
              placeholder="value"
              value={row.value}
              onBlur={field.handleBlur}
              onChange={(event) => set(index, { ...row, value: event.target.value })}
            />
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Remove header"
              onClick={() => field.handleChange(rows.filter((_, i) => i !== index))}
            >
              <Trash2 />
            </Button>
          </div>
        ))}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-fit"
          onClick={() => field.handleChange([...rows, { name: "", value: "" }])}
        >
          <Plus />
          Add header
        </Button>
      </div>
    </FieldFrame>
  );
}
