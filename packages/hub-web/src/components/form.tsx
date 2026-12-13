/**
 * The app's forms: TanStack Form with an Effect Schema as the form's validator (through Standard Schema), and one set
 * of field components so every field looks and behaves the same: a label, the control, the field's error under it,
 * then a description.
 *
 * A form is `useAppForm({ defaultValues, validators: { onChange: formSchema(fields, rules) }, onSubmit })`; fields are
 * `<form.AppField name="…">{(field) => <field.TextField label="…" />}</form.AppField>`, and the submit button is
 * `<form.AppForm><form.SubmitButton>Save</form.SubmitButton></form.AppForm>`. A field shows its error once it was
 * changed and left, or the form was submitted. A failed submit's server error goes on the field it is about
 * (`showOnField`); every other one is a toast, from the mutation's `meta: { error: { title, fields } }`.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { createFormHook, createFormHookContexts, useStore } from "@tanstack/react-form";
import type { AnyFieldApi, AnyFormApi } from "@tanstack/react-form";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Info, Lock, LockOpen, Plus, Trash2, WandSparkles } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { ComponentProps, CSSProperties, FormEvent, ReactNode } from "react";
import { ComboboxControl, SelectControl } from "#/components/choice.tsx";
import type { Choice, ChoiceAction } from "#/components/choice.tsx";
import { decodeFailure, failureMessage, failureTag } from "#/components/errors.tsx";
import type { ServerFields } from "#/components/errors.tsx";
import * as Function from "effect/Function";
import { CodeEditor } from "#/components/lazy-code.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Field, FieldDescription, FieldError, FieldLabel } from "#/components/ui/field.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "#/components/ui/tooltip.tsx";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "#/components/ui/input-group.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { TagInput } from "#/components/tag-input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { cn } from "cn";

/** A form schema as TanStack Form's validator; it validates the values as edited (the schema's encoded side). */
const standard = Schema.toStandardSchemaV1;

/** One rule of a form: the field it is about (a path into the values), whether it holds, and what to say if not. */
export type Rule = readonly [path: ReadonlyArray<PropertyKey>, holds: boolean, message: string];

/**
 * A form's validator: the values' schema (`fields`, as edited), checked by `rules` all at once, so every field shows
 * its own error together and a rule may depend on other fields (only an MCP server needs a URL). Domain schemas enter
 * the rules through `Schema.is`, e.g. `[["id"], Schema.is(Resource.Slug)(value.id), "Use lowercase letters…"]`.
 */
export const formSchema = <
  const Fields extends { readonly [key: string]: Schema.Top & { readonly DecodingServices: never } },
>(
  fields: Fields,
  rules: (value: Schema.Struct<Fields>["Type"]) => ReadonlyArray<Rule>,
) =>
  standard(
    Schema.Struct(fields).check(
      Schema.makeFilter((value: Schema.Struct<Fields>["Type"]) =>
        rules(value).flatMap(([path, holds, issue]) => (holds ? [] : [{ path, issue }])),
      ),
    ),
  );

/** Whether a typed text has more than blanks. */
export const filled = (value: string): boolean => value.trim().length > 0;

/** What TanStack Form keeps as a field's errors: our strings, or Standard Schema issues. */
const FieldErrorValue = Schema.Union([
  Schema.String,
  Schema.Struct({ message: Schema.String }),
  Schema.Array(Schema.Struct({ message: Schema.String })),
]);
const decodeFieldError = Schema.decodeUnknownOption(FieldErrorValue);
const isString = Schema.is(Schema.String);
const isIssues = Schema.is(Schema.Array(Schema.Struct({ message: Schema.String })));

const messagesOf = (errors: ReadonlyArray<unknown>): ReadonlyArray<string> =>
  errors.flatMap((error) =>
    Option.match(decodeFieldError(error), {
      onNone: () => [],
      onSome: (value) =>
        isString(value)
          ? [value]
          : isIssues(value)
            ? value.map((issue) => issue.message)
            : "message" in value
              ? [value.message]
              : [],
    }),
  );

/**
 * The message a field shows: its first error, once it was changed and left, or the form was submitted. Leaving a field
 * untouched (an autofocused one the user clicks away from) shows nothing: an empty form has no errors to show yet.
 */
export function useFieldError(field: AnyFieldApi): string | undefined {
  const submitted = useStore(field.form.store, (state) => state.submissionAttempts > 0);
  const first = useStore(field.store, (state) => messagesOf(state.meta.errors).at(0));
  const touched = useStore(field.store, (state) => state.meta.isBlurred && state.meta.isDirty);
  return touched || submitted ? first : undefined;
}

/**
 * A field's description as an info icon beside its label, shown on hover or focus, so forms stay compact. The text
 * also stays in the field as a screen-reader-only description.
 */
export function FieldTip({ children }: { readonly children: ReactNode }) {
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={<button type="button" aria-hidden tabIndex={-1} />}
          className="inline-flex text-muted-foreground transition-colors hover:text-foreground"
        >
          <Info className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent className="max-w-sm">{children}</TooltipContent>
      </Tooltip>
      <FieldDescription className="sr-only">{children}</FieldDescription>
    </>
  );
}

/**
 * The frame of one field, on shadcn's `Field`: label, control, error, description. Field components use it; a custom
 * control (a picker, a list editor) uses it directly with `useFieldError`.
 */
export function FieldFrame({
  id,
  label,
  description,
  error,
  className,
  children,
}: {
  readonly id?: string | undefined;
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly error?: string | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Field className={cn("grid content-start gap-1.5", className)}>
      {label === undefined ? null : (
        <span className="flex items-center gap-1.5">
          <FieldLabel htmlFor={id} id={id === undefined ? undefined : `${id}-label`}>
            {label}
          </FieldLabel>
          {description === undefined ? null : <FieldTip>{description}</FieldTip>}
        </span>
      )}
      {children}
      {error === undefined ? null : (
        <FieldError id={id === undefined ? undefined : `${id}-error`} className="text-xs">
          {error}
        </FieldError>
      )}
      {/* Without a label there is nothing to hang the tip on, so it stays under the control. */}
      {description === undefined || label !== undefined ? null : (
        <FieldDescription className="text-xs">{description}</FieldDescription>
      )}
    </Field>
  );
}

export const { fieldContext, formContext, useFieldContext, useFormContext } = createFormHookContexts();

export interface FieldProps {
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly className?: string | undefined;
}

function TextField({
  label,
  description,
  className,
  transform,
  ...props
}: FieldProps &
  Omit<ComponentProps<"input">, "value" | "onChange" | "onBlur" | "className"> & {
    /** Applied to what is typed, e.g. trimming an ID as it is typed. */
    readonly transform?: ((value: string) => string) | undefined;
    readonly inputClassName?: string | undefined;
  }) {
  const field = useFieldContext<string>();
  const id = useId();
  const error = useFieldError(field);
  const { inputClassName, ...inputProps } = props;
  return (
    <FieldFrame id={id} label={label} description={description} error={error} className={className}>
      <Input
        id={id}
        name={field.name}
        className={inputClassName}
        aria-invalid={error !== undefined}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        value={field.state.value}
        onBlur={field.handleBlur}
        onChange={(event) =>
          field.handleChange(transform === undefined ? event.target.value : transform(event.target.value))
        }
        {...inputProps}
      />
    </FieldFrame>
  );
}

function TextareaField({
  label,
  description,
  className,
  textareaClassName,
  ...props
}: FieldProps &
  Omit<ComponentProps<"textarea">, "value" | "onChange" | "onBlur" | "className"> & {
    readonly textareaClassName?: string | undefined;
  }) {
  const field = useFieldContext<string>();
  const id = useId();
  const error = useFieldError(field);
  return (
    <FieldFrame id={id} label={label} description={description} error={error} className={className}>
      <Textarea
        id={id}
        name={field.name}
        className={textareaClassName}
        aria-invalid={error !== undefined}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        value={field.state.value}
        onBlur={field.handleBlur}
        onChange={(event) => field.handleChange(event.target.value)}
        {...props}
      />
    </FieldFrame>
  );
}

/** A short, fixed list of string values (shadcn `Select`). `onValueChange` runs after the field changes. */
function SelectField({
  label,
  description,
  className,
  disabled,
  placeholder,
  options,
  onValueChange,
}: FieldProps & {
  readonly disabled?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly options: ReadonlyArray<Choice>;
  readonly onValueChange?: ((value: string) => void) | undefined;
}) {
  const field = useFieldContext<string>();
  const id = useId();
  const error = useFieldError(field);
  return (
    <FieldFrame id={id} label={label} description={description} error={error} className={className}>
      <SelectControl
        id={id}
        value={field.state.value}
        options={options}
        placeholder={placeholder}
        disabled={disabled}
        invalid={error !== undefined}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        onBlur={field.handleBlur}
        onValueChange={(value) => {
          field.handleChange(value);
          onValueChange?.(value);
        }}
      />
    </FieldFrame>
  );
}

/** A list worth searching (shadcn `Combobox`): resources, people, clients, teams, credentials. */
function ComboboxField({
  label,
  description,
  className,
  disabled,
  placeholder,
  searchPlaceholder,
  options,
  empty,
  action,
  onValueChange,
}: FieldProps & {
  readonly disabled?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly searchPlaceholder?: string | undefined;
  readonly options: ReadonlyArray<Choice>;
  readonly empty?: ReactNode;
  readonly action?: ChoiceAction | undefined;
  readonly onValueChange?: ((value: string) => void) | undefined;
}) {
  const field = useFieldContext<string>();
  const id = useId();
  const error = useFieldError(field);
  return (
    <FieldFrame id={id} label={label} description={description} error={error} className={className}>
      <ComboboxControl
        id={id}
        value={field.state.value}
        options={options}
        placeholder={placeholder}
        searchPlaceholder={searchPlaceholder}
        disabled={disabled}
        empty={empty}
        action={action}
        invalid={error !== undefined}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        onBlur={field.handleBlur}
        onValueChange={(value) => {
          field.handleChange(value);
          onValueChange?.(value);
        }}
      />
    </FieldFrame>
  );
}

/**
 * A list of tags (`ReadonlyArray<string>`) as chips in one box with an "Add tag" button (`TagInput`): its popup
 * searches `suggestions` and creates new tags; `fixed` (agx hub's own tags) show first and stay.
 */
function TagsField({
  label = "Labels",
  description = "Group and filter what you add; rules and bundles can pick everything with a label.",
  className,
  suggestions,
  fixed,
  noun = "label",
}: FieldProps & {
  readonly suggestions: ReadonlyArray<string>;
  readonly fixed?: ReadonlyArray<string> | undefined;
  readonly noun?: "label" | "signal" | undefined;
}) {
  const field = useFieldContext<ReadonlyArray<string>>();
  const id = useId();
  const error = useFieldError(field);
  return (
    <FieldFrame id={id} label={label} description={description} error={error} className={className}>
      <TagInput
        id={id}
        value={field.state.value}
        suggestions={suggestions}
        fixed={fixed}
        noun={noun}
        invalid={error !== undefined}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        onBlur={field.handleBlur}
        onChange={(values) => field.handleChange(values)}
      />
    </FieldFrame>
  );
}

/**
 * A list of values one per row (`ReadonlyArray<string>`), each edited in place with its remove button, then an add
 * button: for values too long to read as chips, such as path globs, which wrap rather than scroll out of sight. Blank rows stay while edited; `listValues` drops
 * them on submit.
 */
function ListField({
  label,
  description,
  className,
  placeholder,
  addLabel,
  itemLabel,
  maxLength,
}: FieldProps & {
  readonly placeholder?: string | undefined;
  readonly addLabel: string;
  /** What one row is, for its input's and remove button's labels ("Path glob"). */
  readonly itemLabel: string;
  readonly maxLength?: number | undefined;
}) {
  const field = useFieldContext<ReadonlyArray<string>>();
  const id = useId();
  const error = useFieldError(field);
  const rows = field.state.value;
  return (
    <FieldFrame id={id} label={label} description={description} error={error} className={className}>
      <div className="grid gap-2">
        {rows.map((row, index) => (
          // Rows have no identity besides their place
          <div key={index} className="flex items-start gap-2">
            {/* A one-line value that wraps instead of scrolling, so a long one reads whole; Enter adds no newline. */}
            <Textarea
              id={index === 0 ? id : undefined}
              aria-label={`${itemLabel} ${index + 1}`}
              rows={1}
              className="min-h-8 flex-1 resize-none py-[5px] font-mono leading-5 break-all"
              aria-invalid={error !== undefined}
              placeholder={placeholder}
              maxLength={maxLength}
              value={row}
              onBlur={field.handleBlur}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                }
              }}
              onChange={(event) =>
                field.handleChange(
                  rows.map((current, at) => (at === index ? event.target.value.replaceAll(/[\r\n]+/g, "") : current)),
                )
              }
            />
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={`Remove ${itemLabel.toLowerCase()} ${index + 1}`}
              title="Remove"
              onClick={() => field.handleChange(rows.filter((_, at) => at !== index))}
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
          onClick={() => field.handleChange([...rows, ""])}
        >
          <Plus />
          {addLabel}
        </Button>
      </div>
    </FieldFrame>
  );
}

/** The values of a `ListField` worth keeping: trimmed, without blank rows or repeats. */
export const listValues = (rows: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(rows.flatMap((row) => (row.trim() === "" ? [] : [row.trim()]))),
];

/**
 * Markdown a person writes (instructions, a prompt template) in the code editor: highlighted, with undo history and
 * search, loaded on first render.
 */
function MarkdownField({
  label,
  description,
  className,
  placeholder,
  readOnly = false,
  editorClassName,
}: FieldProps & {
  readonly placeholder?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly editorClassName?: string | undefined;
}) {
  const field = useFieldContext<string>();
  const id = useId();
  const error = useFieldError(field);
  return (
    <FieldFrame id={id} label={label} description={description} error={error} className={className}>
      <CodeEditor
        path={`${field.name}.md`}
        prose
        readOnly={readOnly}
        value={field.state.value}
        placeholder={placeholder}
        aria-labelledby={label === undefined ? undefined : `${id}-label`}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        aria-invalid={error !== undefined}
        onChange={(value) => field.handleChange(value)}
        onBlur={field.handleBlur}
        className={cn(
          "bg-transparent focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 [&_.cm-editor]:min-h-48 dark:bg-input/30",
          editorClassName,
        )}
      />
    </FieldFrame>
  );
}

function SwitchField({
  label,
  description,
  className,
  size = "default",
}: FieldProps & { readonly size?: "sm" | "default" }) {
  const field = useFieldContext<boolean>();
  const id = useId();
  return (
    <Field orientation="horizontal" className={cn("items-start gap-3", className)}>
      <Switch
        id={id}
        size={size}
        checked={field.state.value}
        onCheckedChange={(checked) => field.handleChange(checked)}
      />
      <span className="flex items-center gap-1.5">
        <FieldLabel htmlFor={id} className="font-normal">
          {label}
        </FieldLabel>
        {description === undefined ? null : <FieldTip>{description}</FieldTip>}
      </span>
    </Field>
  );
}

/**
 * An entity's slug ID. While new, it follows the name (`from`), kept unique against `taken`, and is shown locked; the
 * unlock button lets one type it. Once saved (`saved`), it is fixed: harnesses and rules refer to it.
 */
function SlugField({
  label = "ID",
  description,
  className,
  from,
  taken,
  saved = false,
}: FieldProps & {
  readonly from: string;
  readonly taken: ReadonlySet<string>;
  readonly saved?: boolean | undefined;
}) {
  const field = useFieldContext<string>();
  const id = useId();
  const error = useFieldError(field);
  const [unlocked, setUnlocked] = useState(false);
  const generated = Resource.uniqueSlug(Resource.slugify(from), taken);
  const following = !saved && !unlocked;
  useEffect(() => {
    if (following && field.state.value !== generated) {
      field.handleChange(generated);
    }
  }, [following, generated, field]);
  return (
    <FieldFrame
      id={id}
      label={label}
      error={error}
      className={className}
      description={
        description ??
        (saved
          ? "Fixed once created: harnesses and rules refer to it."
          : following
            ? "Made from the name. Unlock it to choose your own; it cannot change once saved."
            : "Lowercase letters, digits and dashes. It cannot change once saved.")
      }
    >
      <InputGroup data-disabled={saved || undefined}>
        <InputGroupInput
          id={id}
          name={field.name}
          className="font-mono"
          readOnly={following}
          disabled={saved}
          aria-invalid={error !== undefined}
          aria-describedby={error === undefined ? undefined : `${id}-error`}
          placeholder={following ? "made from the name" : "e.g. github"}
          value={field.state.value}
          onBlur={field.handleBlur}
          onChange={(event) => field.handleChange(event.target.value.trim().toLowerCase())}
        />
        {saved ? (
          <InputGroupAddon align="inline-end">
            <Lock aria-label="Fixed" />
          </InputGroupAddon>
        ) : (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label={following ? "Edit the ID" : "Make the ID from the name again"}
              title={following ? "Edit the ID" : "Make it from the name again"}
              onClick={() => setUnlocked(!unlocked)}
            >
              {following ? <LockOpen /> : <WandSparkles />}
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
    </FieldFrame>
  );
}

/**
 * Labelled fields and an action in one line, the action level with the controls whatever the labels and errors do:
 * from `md` up a grid whose fields share its rows (label, control, error) through subgrid, the action (`data-action`)
 * in the control row; stacked below `md`. `columns` is the grid's column template from `md` up, one per child.
 * Fields in a row take no description: it would need a fourth row.
 */
export function FieldRow({
  columns,
  className,
  children,
}: {
  readonly columns: string;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div
      // SAFETY: React passes custom properties through `style`; its type only lists the standard ones.
      style={{ "--field-row-columns": columns } as CSSProperties}
      className={cn(
        "grid gap-3 md:grid-flow-col md:grid-cols-(--field-row-columns) md:grid-rows-[auto_auto_auto] md:gap-x-2 md:gap-y-1.5",
        "md:[&>:not([data-action])]:row-span-3 md:[&>:not([data-action])]:grid-rows-subgrid md:[&>[data-action]]:row-start-2",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** The form's submit button: disabled while it submits. */
function SubmitButton({
  children,
  pendingLabel,
  ...props
}: Omit<ComponentProps<typeof Button>, "type"> & { readonly pendingLabel?: ReactNode }) {
  const form = useFormContext();
  const submitting = useStore(form.store, (state) => state.isSubmitting);
  return (
    <Button type="submit" {...props} disabled={submitting || props.disabled === true}>
      {submitting && pendingLabel !== undefined ? pendingLabel : children}
    </Button>
  );
}

/**
 * The `onSubmit` of a form element: checks every rule against the current values, then submits. TanStack Form stops
 * a submit at the first field with an error before running the form's validator again, so a field mounted since the
 * last validation (one a select just revealed) would otherwise keep no error, or a stale one.
 */
export const submitHandler = (form: AnyFormApi) => (event: FormEvent) => {
  event.preventDefault();
  void form.validate("change");
  void form.handleSubmit();
};

export const { useAppForm, withFieldGroup } = createFormHook({
  fieldContext,
  formContext,
  fieldComponents: {
    TextField,
    TextareaField,
    SelectField,
    ComboboxField,
    TagsField,
    ListField,
    MarkdownField,
    SwitchField,
    SlugField,
  },
  formComponents: { SubmitButton },
});

/**
 * What to do with a failed submit (the rejection handler of its mutation): put the error on the field `fields` names
 * for its `_tag`, as that field's submit error, which the field drops once it changes and validates. Errors no field
 * is named for are toasted through the mutation's `meta.error`, given the same `fields`.
 */
export const showOnField = (form: AnyFormApi, fields: ServerFields) =>
  Function.flow(decodeFailure, (failure): void => {
    const tag = failureTag(failure);
    const name = tag === undefined ? undefined : fields[tag];
    if (name !== undefined) {
      form.setFieldMeta(name, (meta) => ({
        ...meta,
        isBlurred: true,
        isDirty: true,
        errorMap: { ...meta.errorMap, onSubmit: failureMessage(failure) },
      }));
    }
  });
