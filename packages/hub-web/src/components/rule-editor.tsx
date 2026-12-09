/**
 * The form of the rule dialog: whose rule it is, its conditions, action and mode, expiry, what it turns on or off, and the tool policies it tightens.
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Organization from "@agx-hub/domain/Organization";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Plus } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Rules from "#/api/Rules.ts";
import { runtime } from "#/api/runtime.ts";
import { ComboboxControl, SelectControl } from "#/components/choice.tsx";
import { modeDetails, cascades, tagGroupsHint } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ItemsField } from "#/components/items-field.tsx";
import { FieldFrame, formSchema, listValues, submitHandler, useAppForm, useFieldContext } from "#/components/form.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

const RuleValues = Schema.Struct({
  /** Whether the form chooses whose rule it is (owners and admins); otherwise it is the signed-in user's. */
  pickOwner: Schema.Boolean,
  level: Schema.Literals(["Org", "Team", "User"]),
  teamId: Schema.String,
  userId: Schema.String,
  action: Rule.Action,
  mode: Rule.CascadeMode,
  tighten: Schema.Record(Schema.String, Schema.toType(Resource.McpServerPolicy)),
  tags: Schema.Array(Schema.String),
  paths: Schema.Array(Schema.String),
  remotes: Schema.Array(Schema.String),
  // mutable: TanStack Form only offers array helpers (push, remove) over mutable arrays
  targets: Schema.mutable(Schema.Array(Schema.toType(Bundle.Item))),
});
type RuleValues = typeof RuleValues.Type;

const RuleForm = formSchema(RuleValues.fields, (value) => [
  [["teamId"], value.level !== "Team" || value.teamId !== "", "Choose a team"],
  [["userId"], !value.pickOwner || value.level !== "User" || value.userId !== "", "Choose a person"],
  [["targets"], value.targets.length > 0, "Add what the rule turns on or off"],
]);

/** Where a new rule starts: its owner, conditions and targets as the page knows them. */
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
    teamId: Rule.Owner.guards.Team(owner) ? owner.teamId : "",
    userId: rule?.userId ?? "",
    action: rule?.action ?? "add",
    mode: rule?.mode ?? "default",
    tighten: rule?.tighten ?? {},
    tags: when.tags ?? [],
    paths: when.path ?? [],
    remotes: when.gitRemote ?? [],
    targets: [...(rule?.targets ?? defaults.targets ?? [])],
  };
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
      const named = new Set<string>(
        value.targets.flatMap((target) => (Bundle.Item.guards.Resource(target) ? [target.resourceId] : [])),
      );
      // A tightening goes with its server: one taken out of the targets, or a removal, tightens nothing.
      const tighten: Rule.Tightenings =
        value.action === "remove"
          ? {}
          : Object.fromEntries(
              Object.entries(value.tighten).flatMap(([resourceId, policy]) =>
                named.has(resourceId) && !Rule.isNoTightening(policy)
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
          action: value.action,
          targets: value.targets,
          mode: value.action === "add" && cascades(owner) ? value.mode : "default",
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
          Turns resources, bundles and tags on, offers them on request (the harness sees them and asks you first), or
          turns them off, where every condition holds; no condition means everywhere.
          {rule === undefined
            ? " A rule with the same owner, conditions, action and mode gets these added instead."
            : null}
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
        <div className="grid gap-4 sm:grid-cols-2">
          <form.AppField name="action">
            {(field) => (
              <field.SelectField
                label="Action"
                options={[
                  { value: "add", label: "Turn on" },
                  {
                    value: "request",
                    label: "On request",
                    detail: "Listed by name; the harness asks you before using it",
                  },
                  { value: "remove", label: "Turn off" },
                ]}
              />
            )}
          </form.AppField>
          <form.Subscribe selector={(state) => state.values.action === "add" && state.values.level !== "User"}>
            {(withMode) =>
              withMode && members !== undefined ? (
                <form.AppField name="mode">
                  {(field) => (
                    <field.SelectField
                      label="Cascade mode"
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
          </form.Subscribe>
        </div>
        <form.Subscribe selector={(state) => [state.values.level, state.values.userId] as const}>
          {([level, userId]) => (
            <form.AppField name="targets">
              {() => (
                <ItemsField
                  names={names}
                  label="What it turns on or off"
                  description="Resources, bundles and tags; a tag reaches everything with it, also what gets it later. A server you have several connections to is listed once per connection."
                  connections
                  // The server takes a personal resource only into its owner's rules.
                  personalOf={
                    members !== undefined && level !== "User"
                      ? null
                      : userId === ""
                        ? (rule?.userId ?? me.data?.user.id ?? null)
                        : userId
                  }
                />
              )}
            </form.AppField>
          )}
        </form.Subscribe>
        <form.Subscribe selector={(state) => [state.values.action, state.values.targets] as const}>
          {([action, targets]) =>
            action === "remove" ? null : (
              <form.AppField name="tighten">{() => <TighteningsField names={names} targets={targets} />}</form.AppField>
            )
          }
        </form.Subscribe>
        <form.AppField name="tags">
          {(field) => (
            <field.TagsField
              label="With context tags"
              suggestions={names.contextTags}
              description={`Harnesses (harness:codex), clients (client:laptop, work) and credentials' tags. ${tagGroupsHint}`}
            />
          )}
        </form.AppField>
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

const noTightening: Resource.McpServerPolicy = { default: "allow", tools: {} };

const floorOptions = [
  { value: "allow", label: "As the server says", detail: "No floor for its tools" },
  { value: "ask", label: "Ask first for every tool" },
  { value: "block", label: "Block every tool" },
];

const toPolicy = (value: string): Resource.ToolPolicy | undefined =>
  Resource.ToolPolicy.literals.find((candidate) => candidate === value);

/**
 * Stricter tool policies, for each MCP server among the targets, where the rule applies: a floor for its tools and
 * per-tool ask or block. Never looser: calls get the strictest of the server's own policy and every applying rule's;
 * loosening means changing the server itself.
 */
function TighteningsField({ names, targets }: { readonly names: Names; readonly targets: ReadonlyArray<Bundle.Item> }) {
  const field = useFieldContext<Record<string, Resource.McpServerPolicy>>();
  const servers = names.resources.filter(
    (resource) =>
      Resource.ResourceSpec.guards.McpServer(resource.spec) &&
      targets.some((target) => Bundle.Item.guards.Resource(target) && target.resourceId === resource.id),
  );
  if (servers.length === 0) {
    return null;
  }
  const value = field.state.value;
  return (
    <FieldFrame
      label="Tighten tool policy"
      description="Where this rule applies, ask first or block more than the server's own policy does. A rule never loosens it: change the server for that."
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

function ServerTightening({
  resource,
  policy,
  onChange,
}: {
  readonly resource: Resource.Resource;
  readonly policy: Resource.McpServerPolicy;
  readonly onChange: (policy: Resource.McpServerPolicy) => void;
}) {
  const [adding, setAdding] = useState("");
  const [level, setLevel] = useState<Resource.ToolPolicy>("ask");
  const listed = useQuery(Api.serverTools(resource.id));
  const own = Resource.ResourceSpec.guards.McpServer(resource.spec) ? resource.spec.policy : Resource.defaultPolicy;
  const toolNames = [
    ...new Set([...(listed.data?.tools.map((tool) => tool.name) ?? []), ...Object.keys(own.tools)]),
  ].filter((name) => policy.tools[name] === undefined);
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
          <ComboboxControl
            aria-label={`A tool of ${resource.name}`}
            size="sm"
            value={adding}
            onValueChange={setAdding}
            placeholder={listed.isPending ? "Listing its tools…" : "A tool…"}
            searchPlaceholder="Search tools…"
            empty={listed.data?.error ?? "No tool matches."}
            options={toolNames.map((name) => ({ value: name, label: name }))}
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
          disabled={adding === ""}
          onClick={() => {
            onChange({ default: policy.default, tools: { ...policy.tools, [adding]: level } });
            setAdding("");
          }}
        >
          <Plus />
          Tighten
        </Button>
      </div>
    </div>
  );
}
