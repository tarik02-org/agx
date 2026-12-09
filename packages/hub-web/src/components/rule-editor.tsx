/**
 * The form of the rule dialog: whose rule it is, its conditions, then what it does: the targets it turns on, offers on
 * request and turns off, each list in a field per kind, with the mode of what it turns on, and the tool policies it
 * tightens.
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Organization from "@agx-hub/domain/Organization";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Asterisk, Plus, Search, Wrench, X } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Rules from "#/api/Rules.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import { modeDetails, cascades, tagGroupsHint, targetKey } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ItemsField, targetKindOf } from "#/components/items-field.tsx";
import type { TargetKind } from "#/components/items-field.tsx";
import {
  FieldFrame,
  formSchema,
  listValues,
  submitHandler,
  useAppForm,
  useFieldContext,
  useFieldError,
} from "#/components/form.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "#/components/ui/combobox.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { FieldError } from "#/components/ui/field.tsx";
import { InputGroupAddon } from "#/components/ui/input-group.tsx";
import { cn } from "cn";

// mutable: TanStack Form only offers array helpers (push, remove) over mutable arrays
const TargetValues = Schema.mutable(Schema.Array(Schema.toType(Bundle.Item)));

const RuleValues = Schema.Struct({
  /** Whether the form chooses whose rule it is (owners and admins); otherwise it is the signed-in user's. */
  pickOwner: Schema.Boolean,
  level: Schema.Literals(["Org", "Team", "User"]),
  teamId: Schema.String,
  userId: Schema.String,
  mode: Rule.CascadeMode,
  tighten: Schema.Record(Schema.String, Schema.toType(Rule.Tightening)),
  tags: Schema.Array(Schema.String),
  paths: Schema.Array(Schema.String),
  remotes: Schema.Array(Schema.String),
  on: TargetValues,
  offer: TargetValues,
  off: TargetValues,
  /** Whether the optional sections are shown: a rule may only turn things on. */
  offers: Schema.Boolean,
  turnsOff: Schema.Boolean,
});
type RuleValues = typeof RuleValues.Type;

const RuleForm = formSchema(RuleValues.fields, (value) => [
  [["teamId"], value.level !== "Team" || value.teamId !== "", "Choose a team"],
  [["userId"], !value.pickOwner || value.level !== "User" || value.userId !== "", "Choose a person"],
  [["on"], Rule.targetCount(value) > 0, "Add what the rule turns on, offers or turns off"],
  [["on"], Rule.repeatedTarget(value) === undefined, "A target is in one list of a rule only"],
]);

/** Where a new rule starts: its owner, conditions and what it turns on, as the page knows them. */
export interface RuleDefaults {
  readonly owner?: Rule.Owner | undefined;
  readonly when?: Rule.Conditions | undefined;
  readonly targets?: ReadonlyArray<Bundle.Item> | undefined;
}

const valuesOf = (rule: Rule.Rule | undefined, defaults: RuleDefaults, pickOwner: boolean): RuleValues => {
  const owner = rule?.owner ?? defaults.owner ?? Rule.Owner.cases.User.make({});
  const when = rule?.when ?? defaults.when ?? {};
  return {
    pickOwner,
    level: owner._tag,
    teamId: Rule.teamOf(owner) ?? "",
    userId: rule?.userId ?? "",
    mode: rule?.mode ?? "default",
    tighten: rule?.tighten ?? {},
    tags: when.tags ?? [],
    paths: when.path ?? [],
    remotes: when.gitRemote ?? [],
    on: [...(rule?.on ?? defaults.targets ?? [])],
    offer: [...(rule?.offer ?? [])],
    off: [...(rule?.off ?? [])],
    offers: (rule?.offer.length ?? 0) > 0,
    turnsOff: (rule?.off.length ?? 0) > 0,
  };
};

/** The fields of a list, one per kind of target, each searching only its kind. */
const kindFields: ReadonlyArray<{
  readonly kind: TargetKind;
  readonly label: string;
  readonly search: string;
  readonly empty: string;
}> = [
  { kind: "skill", label: "Skills", search: "Search skills", empty: "No skill matches." },
  { kind: "mcp_server", label: "MCP servers", search: "Search MCP servers", empty: "No MCP server matches." },
  { kind: "instructions", label: "Instructions", search: "Search instructions", empty: "No instructions match." },
  { kind: "prompt", label: "Prompts", search: "Search prompts", empty: "No prompt matches." },
  { kind: "bundle", label: "Bundles", search: "Search bundles", empty: "No bundle matches." },
  { kind: "tag", label: "Tags", search: "Search resource tags", empty: "No tag matches." },
];

const sections: Readonly<Record<Rule.List, { readonly title: string; readonly description: string }>> = {
  on: { title: "Turn on", description: "What harnesses get where the rule applies." },
  offer: {
    title: "Offer on request",
    description: "Listed by name and what it is for; the harness asks you before using it.",
  },
  off: { title: "Turn off", description: "What harnesses do not get, even where a broader rule turns it on." },
};

export function RuleEditor({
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
  const [defaultValues] = useState(() => valuesOf(rule, defaults, members !== undefined));
  const form = useAppForm({
    defaultValues,
    validators: { onChange: RuleForm },
    onSubmit: ({ value }) => {
      const team = names.teams.find((candidate) => candidate.id === value.teamId);
      const owner =
        members === undefined || value.level === "User"
          ? Rule.Owner.cases.User.make({})
          : value.level === "Team" && team !== undefined
            ? Rule.Owner.cases.Team.make({ teamId: team.id })
            : Rule.Owner.cases.Org.make({});
      const person = members?.find((member) => member.user.id === value.userId)?.user.id;
      const lists: Rule.TargetLists = {
        on: value.on,
        offer: value.offers ? value.offer : [],
        off: value.turnsOff ? value.off : [],
      };
      const tightenable = tightenableOf(lists);
      // A tightening goes with its server: one the rule no longer turns on or offers tightens nothing.
      const tighten: Rule.Tightenings = Object.fromEntries(
        Object.entries(value.tighten).flatMap(([resourceId, policy]) =>
          tightenable.has(resourceId) && !Rule.isNoTightening(policy)
            ? [[Resource.ResourceId.make(resourceId), policy] as const]
            : [],
        ),
      );
      return save
        .mutateAsync({
          owner,
          when: Rule.conditionsOf({
            tags: value.tags,
            path: listValues(value.paths),
            gitRemote: listValues(value.remotes),
          }),
          ...lists,
          mode: lists.on.length > 0 && cascades(owner) ? value.mode : "default",
          tighten,
          // A time-limited grant keeps its expiry when edited.
          expiresAt: rule?.expiresAt ?? null,
          userId: Rule.Owner.guards.User(owner) ? (person ?? rule?.userId ?? undefined) : undefined,
        })
        .then(onSaved, () => undefined);
    },
  });

  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>{rule === undefined ? "Add a rule" : "Edit the rule"}</DialogTitle>
        <DialogDescription>
          Where every condition holds (no condition means everywhere), turns resources, bundles and tags on, offers them
          on request (the harness sees them and asks you first), or turns them off.
          {rule === undefined ? " A rule with the same owner, conditions and mode gets these added instead." : null}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {members === undefined ? null : (
          <div className="grid gap-4 sm:grid-cols-2">
            <form.AppField name="level">
              {(field) => (
                <field.SelectField
                  label="For"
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
        <Section title="When" description="Every condition given must hold; none means everywhere.">
          <form.AppField name="tags">
            {(field) => (
              <field.TagsField
                label="With context tags"
                suggestions={names.contextTags}
                description={`Harnesses (harness:codex), clients (client:laptop, work) and credentials' tags. ${tagGroupsHint}`}
              />
            )}
          </form.AppField>
          <div className="grid gap-4 sm:grid-cols-2">
            <form.AppField name="paths">
              {(field) => (
                <field.ListField
                  label="In paths"
                  itemLabel="Path glob"
                  addLabel="Add path"
                  placeholder="/work/acme/*"
                  maxLength={4000}
                  description="Globs over the context's path; each also covers everything below a matching directory."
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
                  description="Remote globs over host/owner/repo."
                />
              )}
            </form.AppField>
          </div>
        </Section>
        <form.Subscribe
          selector={(state) =>
            [
              state.values.level,
              state.values.userId,
              state.values.on,
              state.values.offer,
              state.values.off,
              state.values.offers,
              state.values.turnsOff,
            ] as const
          }
        >
          {([level, userId, on, offer, off, offers, turnsOff]) => {
            // The server takes a personal resource only into its owner's rules.
            const personalOf =
              members !== undefined && level !== "User"
                ? null
                : userId === ""
                  ? (rule?.userId ?? me.data?.user.id ?? null)
                  : userId;
            const chosen: Rule.TargetLists = { on, offer, off };
            // A target is in one list: each list leaves out what the others have.
            const elsewhere = (list: Rule.List) =>
              Rule.lists.filter((other) => other !== list).flatMap((other) => chosen[other].map(targetKey));
            const fields = (list: Rule.List) => (
              <form.AppField name={list}>
                {() => (
                  <TargetFields
                    names={names}
                    personalOf={personalOf}
                    exclude={elsewhere(list)}
                    title={sections[list].title}
                  />
                )}
              </form.AppField>
            );
            const remove = (list: "offer" | "off", flag: "offers" | "turnsOff") => () => {
              form.setFieldValue(list, []);
              form.setFieldValue(flag, false);
            };
            return (
              <>
                <Section
                  title={sections.on.title}
                  description={sections.on.description}
                  aside={
                    members !== undefined && level !== "User" ? (
                      <form.AppField name="mode">
                        {(field) => (
                          <SelectControl
                            aria-label="Cascade mode"
                            size="sm"
                            className="w-auto"
                            value={field.state.value}
                            onValueChange={(next) =>
                              field.handleChange(Rule.CascadeMode.literals.find((mode) => mode === next) ?? "default")
                            }
                            options={Rule.CascadeMode.literals.map((mode) => ({
                              value: mode,
                              label: mode,
                              detail: modeDetails[mode],
                            }))}
                          />
                        )}
                      </form.AppField>
                    ) : null
                  }
                >
                  {fields("on")}
                </Section>
                {offers ? (
                  <Section
                    title={sections.offer.title}
                    description={sections.offer.description}
                    onRemove={remove("offer", "offers")}
                  >
                    {fields("offer")}
                  </Section>
                ) : null}
                {turnsOff ? (
                  <Section
                    title={sections.off.title}
                    description={sections.off.description}
                    onRemove={remove("off", "turnsOff")}
                  >
                    {fields("off")}
                  </Section>
                ) : null}
                {offers && turnsOff ? null : (
                  <div className="flex flex-wrap gap-2">
                    {offers ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => form.setFieldValue("offers", true)}
                      >
                        <Plus />
                        Offer on request
                      </Button>
                    )}
                    {turnsOff ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => form.setFieldValue("turnsOff", true)}
                      >
                        <Plus />
                        Turn off
                      </Button>
                    )}
                  </div>
                )}
                <form.AppField name="tighten">
                  {() => <TighteningsField names={names} targets={{ on, offer: offers ? offer : [], off: [] }} />}
                </form.AppField>
              </>
            );
          }}
        </form.Subscribe>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel={rule === undefined ? "Adding…" : "Saving…"}>
            {rule === undefined ? "Add" : "Save"}
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

/** A titled group of the form; a removable one has a × in its header. */
function Section({
  title,
  description,
  aside,
  onRemove,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly aside?: React.ReactNode;
  readonly onRemove?: (() => void) | undefined;
  readonly children: React.ReactNode;
}) {
  return (
    <section className="grid gap-3 rounded-lg border p-3" aria-label={title}>
      <header className="flex items-start gap-2">
        <div className="grid min-w-0 flex-1 gap-0.5">
          <h3 className="text-sm font-medium">{title}</h3>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        {aside}
        {onRemove === undefined ? null : (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`Remove ${title}`}
            title="Remove"
            onClick={onRemove}
          >
            <X />
          </Button>
        )}
      </header>
      {children}
    </section>
  );
}

/**
 * One list of the rule's targets, as a field per kind (skills, MCP servers, instructions, prompts, bundles, tags),
 * with the list's error once below them. A target of a resource nobody can see shows in a field of its own.
 */
function TargetFields({
  names,
  personalOf,
  exclude,
  title,
}: {
  readonly names: Names;
  readonly personalOf: string | null;
  readonly exclude: ReadonlyArray<string>;
  readonly title: string;
}) {
  const field = useFieldContext<Array<Bundle.Item>>();
  const error = useFieldError(field);
  const missing = field.state.value.some((item) => targetKindOf(item, names) === "missing");
  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {kindFields.map(({ kind, label, search, empty }) => (
          <ItemsField
            key={kind}
            names={names}
            label={label}
            kind={kind}
            searchLabel={search}
            emptyLabel={empty}
            showError={false}
            connections={kind === "mcp_server"}
            personalOf={personalOf}
            exclude={exclude}
            addLabel={`Add to ${title.toLowerCase()}`}
            description={kind === "tag" ? "Everything with the tag, also what gets it later." : undefined}
          />
        ))}
        {missing ? (
          <ItemsField
            names={names}
            label="Missing"
            kind="missing"
            showError={false}
            personalOf={personalOf}
            exclude={exclude}
            description="Resources that are gone or not yours to see."
          />
        ) : null}
      </div>
      {error === undefined ? null : <FieldError className="text-xs">{error}</FieldError>}
    </div>
  );
}

/** The servers a rule may tighten: the resources it turns on or offers. */
const tightenableOf = (lists: Rule.TargetLists): ReadonlySet<string> =>
  new Set(
    [...lists.on, ...lists.offer].flatMap((target) => (Bundle.Item.guards.Resource(target) ? [target.resourceId] : [])),
  );

const noTightening: Rule.Tightening = { default: "allow", tools: {} };

const floorOptions = [
  { value: "allow", label: "As the server says", detail: "No floor for its tools" },
  { value: "ask", label: "Ask first for every tool" },
  { value: "block", label: "Block every tool" },
];

const toPolicy = (value: string): Resource.ToolPolicy | undefined =>
  Resource.ToolPolicy.literals.find((candidate) => candidate === value);

/**
 * Stricter tool policies, for each MCP server the rule turns on or offers, where the rule applies: a floor for its
 * tools and ask or block per tool or per pattern (`*` any characters). Never looser: calls get the strictest of the
 * server's own policy and every applying rule's; loosening means changing the server itself.
 */
function TighteningsField({ names, targets }: { readonly names: Names; readonly targets: Rule.TargetLists }) {
  const field = useFieldContext<Record<string, Rule.Tightening>>();
  const tightenable = tightenableOf(targets);
  const servers = names.resources.filter(
    (resource) => Resource.ResourceSpec.guards.McpServer(resource.spec) && tightenable.has(resource.id),
  );
  if (servers.length === 0) {
    return null;
  }
  const value = field.state.value;
  return (
    <FieldFrame
      label="Tighten tool policy"
      description="Where this rule applies, ask first or block more than the server's own policy does, by tool or by a pattern such as delete_* (a tool's own name wins over patterns, then the longest pattern). A rule never loosens the policy: change the server for that."
    >
      <div className="grid gap-2">
        {servers.map((resource) => (
          <ServerTightening
            key={resource.id}
            resource={resource}
            policy={value[resource.id] ?? noTightening}
            onChange={(policy) => field.handleChange({ ...value, [resource.id]: policy })}
          />
        ))}
      </div>
    </FieldFrame>
  );
}

/** How many of the tools a pattern matches, as a short phrase: `3 of 12 tools`; empty while they are unknown. */
const matchText = (pattern: string, tools: ReadonlyArray<string> | undefined): string => {
  if (tools === undefined) {
    return "";
  }
  const count = tools.filter((tool) => Resource.toolPatternMatches(pattern, tool)).length;
  return `${count} of ${tools.length} tool${tools.length === 1 ? "" : "s"}`;
};

function ServerTightening({
  resource,
  policy,
  onChange,
}: {
  readonly resource: Resource.Resource;
  readonly policy: Rule.Tightening;
  readonly onChange: (policy: Rule.Tightening) => void;
}) {
  const [adding, setAdding] = useState("");
  const [level, setLevel] = useState<Resource.ToolPolicy>("ask");
  const listed = useQuery(Api.serverTools(resource.id));
  const own = Resource.toolPolicyOf(resource.spec);
  const tools = listed.data?.error === null ? listed.data.tools.map((tool) => tool.name) : undefined;
  const known = [...new Set([...(tools ?? []), ...Object.keys(own.tools)])].filter(
    (name) => policy.tools[name] === undefined,
  );
  return (
    <div className="grid gap-2 rounded-lg border p-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="min-w-0 flex-1 truncate font-medium">{resource.name}</span>
        <SelectControl
          aria-label={`Floor for ${resource.name}'s tools`}
          size="sm"
          className="w-auto"
          value={policy.default}
          onValueChange={(next) => onChange({ default: toPolicy(next) ?? "allow", tools: policy.tools })}
          options={floorOptions}
        />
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
                onChange({
                  default: policy.default,
                  tools: Object.fromEntries(Object.entries(policy.tools).filter(([name]) => name !== tool)),
                })
              }
            >
              ×
            </button>
          </Badge>
        ))}
        {Object.keys(policy.tools).length === 0 ? (
          <span className="px-1 text-xs text-muted-foreground">No tool tightened.</span>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-1 basis-40">
          <ToolPatternPicker
            label={`A tool or pattern of ${resource.name}`}
            value={adding}
            onChange={setAdding}
            tools={known}
            allTools={tools}
            pending={listed.isPending}
            empty={listed.data?.error ?? "Type a tool name or a pattern such as delete_*."}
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
            onChange({ default: policy.default, tools: { ...policy.tools, [adding.trim()]: level } });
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

/**
 * Picks a tool of a server or types a pattern over its tools: a plain trigger showing the choice; the popup's search
 * box lists the tools it matches, and offers what is typed as a pattern (`*` any characters) with how many it matches.
 */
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
  /** The tool or pattern chosen; "" for none. */
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** The tools to offer. */
  readonly tools: ReadonlyArray<string>;
  /** The server's tools now, to count a pattern's matches; `undefined` while unknown. */
  readonly allTools: ReadonlyArray<string> | undefined;
  readonly pending: boolean;
  readonly empty: string;
}) {
  const [typed, setTyped] = useState("");
  const draft = typed.trim();
  const usable = Resource.isToolPattern(draft) && !tools.includes(draft);
  // The typed pattern comes first: Enter takes what was typed rather than the first tool it matches.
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
        <ComboboxEmpty>
          {draft !== "" && !usable ? "Only * is a wildcard; no spaces, ?, [ ] or { }." : empty}
        </ComboboxEmpty>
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
