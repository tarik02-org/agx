/**
 * The form of the rule dialog: name, description, enabled switch, optional Named Context + inline condition
 * refinement, optional priority, target actions (on / offer / off), and tool policy tightenings (for specific
 * MCP servers, server labels, or all MCP servers `*`, including MCP annotation classes).
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Organization from "@agx-hub/domain/Organization";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { Asterisk, ChevronDown, Plus, Search, Trash2, Wrench, X } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Rules from "#/api/Rules.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import {
  cascades,
  modeDetails,
  signalGroupsHint,
  targetKey,
  tighteningTargetLabel,
  useTeamMode,
} from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { ItemsField, targetKindOf } from "#/components/items-field.tsx";
import type { TargetKind } from "#/components/items-field.tsx";
import { conflictIn, listsOfRows, newRow, rowKinds, rowsOf, verbsFor } from "#/components/rule-rows.ts";
import {
  filled,
  formSchema,
  listValues,
  submitHandler,
  useAppForm,
  useFieldContext,
  useFieldError,
} from "#/components/form.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "#/components/ui/collapsible.tsx";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "#/components/ui/combobox.tsx";
import { DialogBody, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { FieldError } from "#/components/ui/field.tsx";
import { InputGroupAddon } from "#/components/ui/input-group.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { cn } from "cn";

const RowValue = Schema.Struct({
  verb: Schema.Literals(Rule.lists),
  kind: Schema.Literals(rowKinds),
  // mutable: TanStack Form only offers array helpers (push, remove) over mutable arrays
  targets: Schema.mutable(Schema.Array(Schema.toType(Bundle.Item))),
});

const RuleValues = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  enabled: Schema.Boolean,
  priority: Schema.String,
  /** Whether the form chooses whose rule it is (owners and admins in Team mode); otherwise it is the signed-in user's. */
  pickOwner: Schema.Boolean,
  level: Schema.Literals(["Org", "Team", "User"]),
  teamId: Schema.String,
  userId: Schema.String,
  mode: Rule.CascadeMode,
  contextId: Schema.String,
  tighten: Schema.Record(Schema.String, Schema.toType(Rule.Tightening)),
  signals: Schema.Array(Schema.String),
  paths: Schema.Array(Schema.String),
  remotes: Schema.Array(Schema.String),
  rows: Schema.mutable(Schema.Array(RowValue)),
});
type RuleValues = typeof RuleValues.Type;

const verbLabels: Readonly<Record<Rule.List, string>> = {
  on: "On",
  offer: "Offer",
  off: "Off",
};

const hasAnyTightening = (tighten: Readonly<Record<string, Rule.Tightening>>): boolean =>
  Object.values(tighten).some((policy) => !Rule.isNoTightening(policy));

const isValidPriority = (value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed === "") {
    return true;
  }
  const num = Number(trimmed);
  return Number.isInteger(num) && num >= -1000 && num <= 1000;
};

const RuleForm = formSchema(RuleValues.fields, (value) => [
  [["name"], filled(value.name), "Give the rule a name"],
  [["priority"], isValidPriority(value.priority), "Whole number between -1000 and 1000"],
  [["teamId"], value.level !== "Team" || value.teamId !== "", "Choose a team"],
  [["userId"], !value.pickOwner || value.level !== "User" || value.userId !== "", "Choose a person"],
  [
    ["rows"],
    Rule.targetCount(listsOfRows(value.rows)) > 0 || hasAnyTightening(value.tighten),
    "Add at least one target or a tool policy tightening",
  ],
  ...value.rows.map((row, index) => {
    const verbs = value.rows
      .filter((other, at) => at !== index && other.verb !== row.verb)
      .filter((other) => other.targets.some((target) => row.targets.some((ours) => Rule.sameTarget(ours, target))))
      .map((other) => verbLabels[other.verb]);
    return [
      ["rows", index, "targets"],
      conflictIn(value.rows, index) === undefined,
      `Already in an ${verbs[0] ?? "other"} row`,
    ] as const;
  }),
  ...value.rows.map(
    (row, index) =>
      [
        ["rows", index, "targets"],
        verbsFor(row.kind).includes(row.verb),
        "System prompt edits are on or off; they cannot be offered on request",
      ] as const,
  ),
]);

export interface RuleDefaults {
  readonly owner?: Rule.Owner | undefined;
  readonly contextId?: NamedContext.ContextId | null | undefined;
  readonly when?: Rule.Conditions | undefined;
  readonly targets?: ReadonlyArray<Bundle.Item> | undefined;
}

const valuesOf = (
  rule: Rule.Rule | undefined,
  defaults: RuleDefaults,
  pickOwner: boolean,
  names: Names,
): RuleValues => {
  const owner = rule?.owner ?? defaults.owner ?? Rule.Owner.cases.User.make({});
  const when = rule?.when ?? defaults.when ?? {};
  const lists = rule ?? Rule.listsOf({ on: defaults.targets });
  const initialRows = rowsOf(lists, (item) => targetKindOf(item, names)).map((row) => ({
    ...row,
    targets: [...row.targets],
  }));
  return {
    name: rule?.name ?? "",
    description: rule?.description ?? "",
    enabled: rule?.enabled ?? true,
    priority: rule === undefined || rule.priority === 0 ? "" : String(rule.priority),
    pickOwner,
    level: owner._tag,
    teamId: Rule.teamOf(owner) ?? "",
    userId: rule?.userId ?? "",
    mode: rule?.mode ?? "default",
    contextId: rule?.contextId ?? defaults.contextId ?? "",
    tighten: rule?.tighten ?? {},
    signals: when.signals ?? [],
    paths: when.path ?? [],
    remotes: when.gitRemote ?? [],
    rows: rule !== undefined && Rule.targetCount(lists) === 0 ? [] : initialRows,
  };
};

const kindChoices: Readonly<
  Record<TargetKind, { readonly label: string; readonly search: string; readonly empty: string }>
> = {
  skill: { label: "Skills", search: "Search skills", empty: "No skill matches." },
  mcp_server: { label: "MCP", search: "Search MCP servers", empty: "No MCP server matches." },
  instructions: { label: "Instructions", search: "Search instructions", empty: "No instructions match." },
  prompt: { label: "Prompts", search: "Search prompts", empty: "No prompt matches." },
  system_prompt: {
    label: "System prompts",
    search: "Search system prompt edits",
    empty: "No system prompt edit matches.",
  },
  bundle: { label: "Bundles", search: "Search bundles", empty: "No bundle matches." },
  label: { label: "Labels", search: "Search resource labels", empty: "No label matches." },
  missing: { label: "Missing", search: "Search", empty: "Gone, or not yours to see." },
};

const toVerb = (value: string): Rule.List => Rule.lists.find((verb) => verb === value) ?? "on";
const toKind = (value: string): TargetKind => rowKinds.find((kind) => kind === value) ?? "skill";

export function RuleEditor(props: {
  readonly rule: Rule.Rule | undefined;
  readonly names: Names;
  readonly defaults: RuleDefaults;
  readonly members: ReadonlyArray<Organization.Member> | undefined;
  readonly onSaved: () => void;
}) {
  if (!props.names.loaded) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{props.rule === undefined ? "Add a rule" : "Edit rule"}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <Skeleton className="h-40 w-full" />
        </DialogBody>
      </>
    );
  }
  return <RuleEditorForm {...props} />;
}

function RuleEditorForm({
  rule,
  names,
  defaults,
  members,
  onSaved,
}: {
  readonly rule: Rule.Rule | undefined;
  readonly names: Names;
  readonly defaults: RuleDefaults;
  readonly members: ReadonlyArray<Organization.Member> | undefined;
  readonly onSaved: () => void;
}) {
  const me = useQuery(Api.me);
  const teamMode = useTeamMode();
  // Show owner/team pickers in Team mode when managing, or if editing an existing Org/Team rule.
  const showOwnerPicker = members !== undefined && (teamMode || (rule !== undefined && cascades(rule.owner)));
  const [advancedOpen, setAdvancedOpen] = useState(
    () =>
      (rule !== undefined && (rule.priority !== 0 || Rule.conditionCount(rule.when) > 0)) ||
      (defaults.when !== undefined && Rule.conditionCount(defaults.when) > 0),
  );
  const save = useMutation({
    mutationFn: (payload: Rule.CreateRule) =>
      rule === undefined
        ? runtime.runPromise(Rules.create(payload))
        : runtime.runPromise(Rules.update(rule.id, payload)),
    meta: {
      error: { title: rule === undefined ? "Could not add the rule" : "Could not save the rule" },
      invalidates: Api.ruleChanges,
    },
  });
  const [defaultValues] = useState(() => valuesOf(rule, defaults, showOwnerPicker, names));
  const form = useAppForm({
    defaultValues,
    validators: { onChange: RuleForm },
    onSubmit: ({ value }) => {
      const team = names.teams.find((candidate) => candidate.id === value.teamId);
      const owner =
        !showOwnerPicker || value.level === "User"
          ? Rule.Owner.cases.User.make({})
          : value.level === "Team" && team !== undefined
            ? Rule.Owner.cases.Team.make({ teamId: team.id })
            : Rule.Owner.cases.Org.make({});
      const person = members?.find((member) => member.user.id === value.userId)?.user.id;
      const lists = listsOfRows(value.rows);
      const tighten: Rule.Tightenings = Object.fromEntries(
        Object.entries(value.tighten).flatMap(([key, policy]) => {
          const normalized = Rule.normalizeTightening(policy);
          return !Rule.isNoTightening(normalized) ? [[key, normalized] as const] : [];
        }),
      );
      const priority = value.priority.trim() === "" ? 0 : Number(value.priority.trim());
      return save
        .mutateAsync({
          name: value.name.trim(),
          description: value.description.trim(),
          enabled: value.enabled,
          priority,
          // Editing a quick toggle in the rule editor promotes it to a curated manual rule.
          kind: rule?.kind === "grant" ? "grant" : "manual",
          owner,
          contextId: value.contextId === "" ? null : NamedContext.ContextId.make(value.contextId),
          when: Rule.conditionsOf({
            signals: value.signals,
            path: listValues(value.paths),
            gitRemote: listValues(value.remotes),
          }),
          ...lists,
          mode: lists.on.length > 0 && cascades(owner) ? value.mode : "default",
          tighten,
          expiresAt: rule?.expiresAt ?? null,
          userId: Rule.Owner.guards.User(owner) ? (person ?? rule?.userId ?? undefined) : undefined,
        })
        .then(onSaved, () => undefined);
    },
  });

  const contextOptions = [
    { value: "", label: "Global (everywhere)" },
    ...names.contexts.map((ctx) => ({
      value: ctx.id,
      label: ctx.name,
      detail: ctx.description === "" ? undefined : ctx.description,
    })),
  ];

  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader
        description="Turn resources on, offer them on request, turn them off, or tighten MCP tool policies in a context."
        actions={
          <form.AppForm>
            <form.SubmitButton pendingLabel={rule === undefined ? "Adding…" : "Saving…"}>
              {rule === undefined ? "Add rule" : "Save"}
            </form.SubmitButton>
          </form.AppForm>
        }
      >
        <DialogTitle>{rule === undefined ? "Add a rule" : `Edit "${rule.name}"`}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div className="grid gap-3">
          <div className="flex flex-wrap items-start gap-3">
            <form.AppField name="name">
              {(field) => (
                <field.TextField
                  label="Name"
                  className="min-w-48 flex-1"
                  placeholder="e.g. Work stack, Coding defaults, Prod read-only"
                  maxLength={120}
                  autoFocus={rule === undefined}
                />
              )}
            </form.AppField>
            <form.AppField name="enabled">
              {(field) => <field.SwitchField label="Enabled" className="pt-6" />}
            </form.AppField>
          </div>
          <form.AppField name="description">
            {(field) => (
              <field.TextField
                label="Description"
                placeholder="Why this rule exists (shown in Explain / provenance)"
                maxLength={500}
              />
            )}
          </form.AppField>
        </div>

        {!showOwnerPicker ? null : (
          <div className="grid gap-4 sm:grid-cols-2">
            <form.AppField name="level">
              {(field) => (
                <field.SelectField
                  label="Owner"
                  options={[
                    { value: "Org", label: "Everyone in the organization" },
                    { value: "Team", label: "A team" },
                    { value: "User", label: "One person" },
                  ]}
                />
              )}
            </form.AppField>
            <form.Subscribe selector={(state) => state.values.level}>
              {(level) =>
                Match.value(level).pipe(
                  Match.when("Team", () => (
                    <form.AppField name="teamId">
                      {(field) => (
                        <field.ComboboxField
                          label="Team"
                          placeholder="Choose a team…"
                          options={names.teams.map((team) => ({ value: team.id, label: team.name }))}
                        />
                      )}
                    </form.AppField>
                  )),
                  Match.when("User", () => (
                    <form.AppField name="userId">
                      {(field) => (
                        <field.ComboboxField
                          label="Person"
                          placeholder="Choose a person…"
                          options={members.map((member) => ({
                            value: member.user.id,
                            label: member.user.name,
                            detail: member.user.email,
                          }))}
                        />
                      )}
                    </form.AppField>
                  )),
                  Match.orElse(() => null),
                )
              }
            </form.Subscribe>
          </div>
        )}

        <Section
          title="Where it applies"
          description="Pick a named context or leave Global, and optionally refine with extra signals, paths, or priority."
        >
          <form.AppField name="contextId">
            {(field) => <field.SelectField label="Context" options={contextOptions} />}
          </form.AppField>
          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="grid gap-3">
            <CollapsibleTrigger
              render={<Button type="button" variant="ghost" size="sm" className="w-fit px-0 hover:bg-transparent" />}
            >
              Extra conditions & priority
              <ChevronDown className={advancedOpen ? "rotate-180 transition-transform" : "transition-transform"} />
            </CollapsibleTrigger>
            <CollapsibleContent className="grid gap-3 border-t pt-3">
              <form.AppField name="signals">
                {(field) => (
                  <field.TagsField
                    label="With signals"
                    noun="signal"
                    suggestions={names.contextSignals}
                    description={`harness:codex, client:laptop, work… ${signalGroupsHint}`}
                  />
                )}
              </form.AppField>
              <div className="grid gap-3">
                <form.AppField name="paths">
                  {(field) => (
                    <field.ListField
                      label="In paths"
                      itemLabel="Path glob"
                      addLabel="Add path"
                      placeholder="/work/acme/*"
                      maxLength={4000}
                      description="Globs; a match covers its subtree."
                    />
                  )}
                </form.AppField>
                <form.AppField name="remotes">
                  {(field) => (
                    <field.ListField
                      label="In repositories"
                      itemLabel="Remote glob"
                      addLabel="Add repository"
                      placeholder="github.com/acme/*"
                      maxLength={4000}
                      description="Globs over host/owner/repo."
                    />
                  )}
                </form.AppField>
              </div>
              <form.AppField name="priority">
                {(field) => (
                  <field.TextField
                    label="Priority"
                    className="sm:max-w-44"
                    inputMode="numeric"
                    placeholder="0"
                    description="Higher number overrides lower (default 0). Equal scope resolves Off > Offer > On."
                  />
                )}
              </form.AppField>
            </CollapsibleContent>
          </Collapsible>
        </Section>

        <form.Subscribe selector={(state) => [state.values.level, state.values.userId, state.values.rows] as const}>
          {([level, userId, rows]) => {
            const personalOf =
              showOwnerPicker && level !== "User"
                ? null
                : userId === ""
                  ? (rule?.userId ?? me.data?.user.id ?? null)
                  : userId;
            const elsewhere = (index: number) =>
              rows.flatMap((row, at) => (at === index ? [] : row.targets.map(targetKey)));
            return (
              <>
                <Section
                  title="Targets"
                  description="Turn resources on, offer them on request, or turn them off. Optional if this rule only tightens tool policies."
                  aside={
                    showOwnerPicker && level !== "User" ? (
                      <form.AppField name="mode">
                        {(field) => (
                          <SelectControl
                            aria-label="Cascade mode of what it turns on"
                            size="sm"
                            className="w-auto"
                            value={field.state.value}
                            onValueChange={(next) =>
                              field.handleChange(Rule.CascadeMode.literals.find((mode) => mode === next) ?? "default")
                            }
                            options={Rule.CascadeMode.literals.map((mode) => ({
                              value: mode,
                              label: `Turns on: ${mode}`,
                              detail: modeDetails[mode],
                            }))}
                          />
                        )}
                      </form.AppField>
                    ) : null
                  }
                >
                  <form.AppField name="rows" mode="array">
                    {(rowsField) => (
                      <div className="grid gap-2">
                        {rows.map((row, index) => (
                          <ActionRow
                            key={index}
                            verb={row.verb}
                            kind={row.kind}
                            onVerb={(verb) => form.setFieldValue(`rows[${index}].verb`, verb)}
                            onKind={(kind) => {
                              form.setFieldValue(`rows[${index}].kind`, kind);
                              form.setFieldValue(`rows[${index}].targets`, []);
                              if (!verbsFor(kind).includes(row.verb)) {
                                form.setFieldValue(`rows[${index}].verb`, "on");
                              }
                            }}
                            onRemove={() => rowsField.removeValue(index)}
                          >
                            <form.AppField name={`rows[${index}].targets`}>
                              {() => (
                                <ItemsField
                                  names={names}
                                  kind={row.kind}
                                  searchLabel={kindChoices[row.kind].search}
                                  emptyLabel={kindChoices[row.kind].empty}
                                  connections={row.kind === "mcp_server"}
                                  personalOf={personalOf}
                                  exclude={elsewhere(index)}
                                />
                              )}
                            </form.AppField>
                          </ActionRow>
                        ))}
                        <RowsError />
                        <div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => rowsField.pushValue({ ...newRow(), targets: [] })}
                          >
                            <Plus />
                            Add target action
                          </Button>
                        </div>
                      </div>
                    )}
                  </form.AppField>
                </Section>
                <form.AppField name="tighten">
                  {() => <TighteningsField names={names} targets={listsOfRows(rows)} />}
                </form.AppField>
              </>
            );
          }}
        </form.Subscribe>
      </DialogBody>
    </form>
  );
}

function RowsError() {
  const field = useFieldContext<ReadonlyArray<unknown>>();
  const error = useFieldError(field);
  return error === undefined ? null : <FieldError className="text-xs">{error}</FieldError>;
}

function ActionRow({
  verb,
  kind,
  onVerb,
  onKind,
  onRemove,
  children,
}: {
  readonly verb: Rule.List;
  readonly kind: TargetKind;
  readonly onVerb: (verb: Rule.List) => void;
  readonly onKind: (kind: TargetKind) => void;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const kinds = rowKinds.filter((candidate) => candidate !== "missing" || kind === "missing");
  return (
    <div
      className="flex flex-wrap items-start gap-2"
      role="group"
      aria-label={`${verbLabels[verb]} ${kindChoices[kind].label}`}
    >
      <SelectControl
        aria-label="What the action does"
        size="sm"
        className="w-24"
        value={verb}
        onValueChange={(next) => onVerb(toVerb(next))}
        options={verbsFor(kind).map((value) => ({ value, label: verbLabels[value] }))}
      />
      <SelectControl
        aria-label="Kind of target"
        size="sm"
        className="w-32"
        value={kind}
        onValueChange={(next) => onKind(toKind(next))}
        options={kinds.map((value) => ({ value, label: kindChoices[value].label }))}
      />
      <div className="min-w-48 flex-1">{children}</div>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        aria-label="Remove the action"
        title="Remove"
        onClick={onRemove}
      >
        <X />
      </Button>
    </div>
  );
}

function Section({
  title,
  description,
  aside,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly aside?: React.ReactNode;
  readonly children: React.ReactNode;
}) {
  return (
    <section className="grid gap-3 rounded-lg border p-3" aria-label={title}>
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="text-sm font-medium">{title}</h3>
          <InfoTip label={`About ${title}`}>{description}</InfoTip>
        </div>
        {aside}
      </header>
      {children}
    </section>
  );
}

const targetedServersOf = (lists: Rule.TargetLists): ReadonlyArray<string> => [
  ...new Set(
    [...lists.on, ...lists.offer].flatMap((target) => (Bundle.Item.guards.Resource(target) ? [target.resourceId] : [])),
  ),
];

const noTightening: Rule.Tightening = { default: "allow", tools: {} };

const floorOptions = [
  { value: "allow", label: "As the server says", detail: "No floor for its tools" },
  { value: "ask", label: "Ask first for every tool" },
  { value: "block", label: "Block every tool" },
];

const annotationOptions = [
  { value: "", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask first" },
  { value: "block", label: "Block" },
];

const toPolicy = (value: string): Resource.ToolPolicy | undefined =>
  Resource.ToolPolicy.literals.find((candidate) => candidate === value);

/**
 * Stricter tool policies for MCP servers: supports targeting specific servers, `label:<label>`, or `*` (all MCP
 * servers), even in standalone policy rules with no target actions.
 */
function TighteningsField({ names, targets }: { readonly names: Names; readonly targets: Rule.TargetLists }) {
  const field = useFieldContext<Record<string, Rule.Tightening>>();
  const [pickKey, setPickKey] = useState("");
  const value = field.state.value;
  const mcpServers = names.resources.filter((resource) => Resource.ResourceSpec.guards.McpServer(resource.spec));
  const targetedServerIds = targetedServersOf(targets).filter((id) => mcpServers.some((server) => server.id === id));
  const shownKeys = [...new Set([...Object.keys(value), ...targetedServerIds])];

  const availableTargets: ReadonlyArray<{ readonly value: string; readonly label: string; readonly detail?: string }> =
    [
      ...(shownKeys.includes("*")
        ? []
        : [{ value: "*", label: "All MCP servers (*)", detail: "Tightens every active MCP server" }]),
      ...names.labels
        .filter(({ label }) => !shownKeys.includes(`label:${label}`))
        .map(({ label, count }) => ({
          value: `label:${label}`,
          label: `Servers labeled ${label}`,
          detail: `${count} resource${count === 1 ? "" : "s"}`,
        })),
      ...mcpServers
        .filter((server) => !shownKeys.includes(server.id))
        .map((server) => ({ value: server.id, label: server.name, detail: server.id })),
    ];

  return (
    <Section
      title="Tighten tool policies"
      description="Tighten MCP servers in this context — by server, by label, or all servers (*). Rules never loosen a server's own policy."
    >
      <div className="grid gap-2">
        {shownKeys.map((key) => {
          const server = mcpServers.find((candidate) => candidate.id === key);
          return (
            <TighteningCard
              key={key}
              targetKey={key}
              label={tighteningTargetLabel(key, names)}
              server={server}
              policy={value[key] ?? noTightening}
              removable={!targetedServerIds.includes(key) || !Rule.isNoTightening(value[key] ?? noTightening)}
              onChange={(policy) => field.handleChange({ ...value, [key]: policy })}
              onRemove={() => field.handleChange(Object.fromEntries(Object.entries(value).filter(([k]) => k !== key)))}
            />
          );
        })}
        {availableTargets.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <SelectControl
              aria-label="Add server or label to tighten"
              size="sm"
              className="min-w-52 flex-1 sm:max-w-xs"
              value={pickKey}
              onValueChange={setPickKey}
              options={[{ value: "", label: "Add policy tightening for…" }, ...availableTargets]}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pickKey === ""}
              onClick={() => {
                if (pickKey !== "") {
                  field.handleChange({ ...value, [pickKey]: noTightening });
                  setPickKey("");
                }
              }}
            >
              <Plus />
              Add tightening
            </Button>
          </div>
        )}
      </div>
    </Section>
  );
}

const matchText = (pattern: string, tools: ReadonlyArray<string> | undefined): string => {
  if (tools === undefined) {
    return "";
  }
  const count = tools.filter((tool) => Resource.toolPatternMatches(pattern, tool)).length;
  return `${count} of ${tools.length} tool${tools.length === 1 ? "" : "s"}`;
};

function TighteningCard({
  targetKey: key,
  label,
  server,
  policy,
  removable,
  onChange,
  onRemove,
}: {
  readonly targetKey: string;
  readonly label: string;
  readonly server: Resource.Resource | undefined;
  readonly policy: Rule.Tightening;
  readonly removable: boolean;
  readonly onChange: (policy: Rule.Tightening) => void;
  readonly onRemove: () => void;
}) {
  const [adding, setAdding] = useState("");
  const [level, setLevel] = useState<Resource.ToolPolicy>("ask");
  const listed = useQuery({
    ...Api.serverTools(server?.id ?? Resource.ResourceId.make("none")),
    enabled: server !== undefined,
  });
  const own = server === undefined ? Resource.defaultPolicy : Resource.toolPolicyOf(server.spec);
  const tools =
    server !== undefined && listed.data?.error === null ? listed.data.tools.map((tool) => tool.name) : undefined;
  const known = [...new Set([...(tools ?? []), ...Object.keys(own.tools)])].filter(
    (name) => policy.tools[name] === undefined,
  );

  const makePolicy = (
    nextDefault: Resource.ToolPolicy,
    nextTools: Readonly<Record<string, Resource.ToolPolicy>>,
    nextAnnotations: Resource.AnnotationPolicies | undefined = policy.annotations,
  ): Rule.Tightening => {
    const out: Types.Mutable<Rule.Tightening> = { default: nextDefault, tools: nextTools };
    if (nextAnnotations !== undefined) {
      out.annotations = nextAnnotations;
    }
    return out;
  };

  const setAnnotation = (field: "readOnly" | "write" | "destructive", raw: string) => {
    const chosen = toPolicy(raw);
    const nextAnn: Types.Mutable<Resource.AnnotationPolicies> = {};
    if (policy.annotations?.readOnly !== undefined) {
      nextAnn.readOnly = policy.annotations.readOnly;
    }
    if (policy.annotations?.write !== undefined) {
      nextAnn.write = policy.annotations.write;
    }
    if (policy.annotations?.destructive !== undefined) {
      nextAnn.destructive = policy.annotations.destructive;
    }
    if (chosen === undefined) {
      delete nextAnn[field];
    } else {
      nextAnn[field] = chosen;
    }
    onChange(makePolicy(policy.default, policy.tools, Object.keys(nextAnn).length === 0 ? undefined : nextAnn));
  };

  return (
    <div className="grid gap-2 rounded-lg border p-2.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="min-w-0 flex-1 truncate font-medium">
          {label}
          {key === "*" || key.startsWith("label:") ? (
            <span className="ml-1.5 font-mono text-xs text-muted-foreground">{key}</span>
          ) : null}
        </span>
        <SelectControl
          aria-label={`Floor for ${label}`}
          size="sm"
          className="w-auto"
          value={policy.default}
          onValueChange={(next) => onChange(makePolicy(toPolicy(next) ?? "allow", policy.tools))}
          options={floorOptions}
        />
        {removable ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`Remove ${label} tightening`}
            onClick={onRemove}
          >
            <Trash2 />
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Annotations:</span>
        {(
          [
            ["readOnly", "Read-only"],
            ["write", "Write"],
            ["destructive", "Destructive"],
          ] as const
        ).map(([field, caption]) => (
          <label key={field} className="inline-flex items-center gap-1">
            <span className="text-muted-foreground">{caption}</span>
            <SelectControl
              aria-label={`${caption} tools on ${label}`}
              size="sm"
              className="w-26"
              value={policy.annotations?.[field] ?? ""}
              onValueChange={(next) => setAnnotation(field, next)}
              options={annotationOptions}
            />
          </label>
        ))}
      </div>
      <div className="flex min-h-6 flex-wrap items-center gap-1">
        {Object.entries(policy.tools).map(([tool, value]) => (
          <Badge key={tool} variant="secondary" className="gap-1 font-mono font-normal">
            {tool}: {value}
            {Resource.isWildcard(tool) && tools !== undefined ? (
              <span className="font-sans text-muted-foreground">({matchText(tool, tools)})</span>
            ) : null}
            <button
              type="button"
              className="cursor-pointer"
              aria-label={`Stop tightening ${tool}`}
              onClick={() =>
                onChange(
                  makePolicy(
                    policy.default,
                    Object.fromEntries(Object.entries(policy.tools).filter(([name]) => name !== tool)),
                  ),
                )
              }
            >
              ×
            </button>
          </Badge>
        ))}
        {Object.keys(policy.tools).length === 0 ? (
          <span className="px-1 text-xs text-muted-foreground">No per-tool override.</span>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-1 basis-40">
          <ToolPatternPicker
            label={`A tool or pattern of ${label}`}
            value={adding}
            onChange={setAdding}
            tools={known}
            allTools={tools}
            pending={server !== undefined && listed.isPending}
            empty={listed.data?.error ?? "A tool name or pattern, e.g. delete_*."}
          />
        </div>
        <SelectControl
          aria-label="Policy for the tool"
          size="sm"
          className="w-32"
          value={level}
          onValueChange={(next) => setLevel(toPolicy(next) ?? "ask")}
          options={[
            { value: "ask", label: "Ask first" },
            { value: "block", label: "Block" },
          ]}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!Resource.isToolPattern(adding)}
          onClick={() => {
            onChange(makePolicy(policy.default, { ...policy.tools, [adding.trim()]: level }));
            setAdding("");
          }}
        >
          <Plus />
          Tighten
        </Button>
      </div>
      {adding !== "" && Resource.isWildcard(adding) && tools !== undefined ? (
        <p className="text-xs text-muted-foreground">
          <span className="font-mono">{adding}</span> matches {matchText(adding, tools)} it has now
          {tools.some((tool) => Resource.toolPatternMatches(adding, tool))
            ? `: ${tools.filter((tool) => Resource.toolPatternMatches(adding, tool)).join(", ")}`
            : ""}
          .
        </p>
      ) : null}
    </div>
  );
}

function ToolPatternPicker({
  label,
  value,
  onChange,
  tools,
  allTools,
  pending,
  empty,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly tools: ReadonlyArray<string>;
  readonly allTools: ReadonlyArray<string> | undefined;
  readonly pending: boolean;
  readonly empty: string;
}) {
  const [typed, setTyped] = useState("");
  const draft = typed.trim();
  const usable = Resource.isToolPattern(draft) && !tools.includes(draft);
  const items = [...(usable ? [draft] : []), ...tools];
  return (
    <Combobox<string>
      items={items}
      value={value === "" ? null : value}
      inputValue={typed}
      autoHighlight
      onInputValueChange={setTyped}
      filter={(item, query) => {
        const needle = query.trim();
        return (
          item === draft ||
          needle === "" ||
          (Resource.isWildcard(needle) ? Resource.toolPatternMatches(needle, item) : item.includes(needle))
        );
      }}
      onValueChange={(next) => {
        onChange(next ?? "");
        setTyped("");
      }}
      onOpenChange={(open) => {
        if (!open) {
          setTyped("");
        }
      }}
    >
      <ComboboxTrigger
        aria-label={label}
        data-size="sm"
        className="flex h-7 w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent py-1 pr-2 pl-2.5 text-sm whitespace-nowrap outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30 dark:hover:bg-input/50"
      >
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-left font-mono",
            value === "" && "font-sans text-muted-foreground",
          )}
        >
          {value === "" ? (pending ? "Listing its tools…" : "A tool or pattern…") : value}
        </span>
      </ComboboxTrigger>
      <ComboboxContent className="min-w-72">
        <ComboboxInput
          placeholder="Tool name or pattern, e.g. delete_*…"
          aria-label="Tool name or pattern"
          showTrigger={false}
        >
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty>{draft !== "" && !usable ? "Only * is a wildcard." : empty}</ComboboxEmpty>
        <ComboboxList>
          {(item: string) => (
            <ComboboxItem key={item} value={item}>
              {item === draft && usable ? (
                <Asterisk className="text-muted-foreground" />
              ) : (
                <Wrench className="text-muted-foreground" />
              )}
              <span className="grid min-w-0">
                <span className="truncate font-mono">{item}</span>
                {item === draft && usable ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {Resource.isWildcard(item)
                      ? allTools === undefined
                        ? "Pattern"
                        : `Pattern · matches ${matchText(item, allTools)}`
                      : "A tool it does not list now"}
                  </span>
                ) : null}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
