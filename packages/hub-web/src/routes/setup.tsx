import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Glob from "effect/Glob";
import * as Schema from "effect/Schema";
import { BookText, ChevronDown, Lock, MessageSquareText, PenLine, Plus, Server, SquareTerminal } from "lucide-react";
import { useEffect } from "react";
import * as Api from "#/api/Api.ts";
import * as Rules from "#/api/Rules.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import { specificity, useNames } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ContextPicker, contextKey, ContextSearch, contextSignalsOf, requestOf } from "#/components/context-picker.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RuleDialog, RuleRow, RuleSearch, useRuleDialogs } from "#/components/rules.tsx";
import { SelectionView } from "#/components/selection-view.tsx";
import type { State } from "#/components/selection-why.tsx";
import type { FromSetup } from "#/components/turn-on.ts";
import { Button } from "#/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { seenSetup, writeStored } from "#/lib/local-storage.ts";

const SetupSearch = Schema.Struct({
  ...ContextSearch.fields,
  /**
   * When the switches' rules apply: `everywhere`, `client` (the client picked, by its `client:<name>` tag),
   * `tag:<tag>` (a tag of the client, or a context tag picked, such as `harness:codex`) or `project` (the path or
   * remote picked).
   */
  at: Schema.optional(Schema.String),
  ...RuleSearch.fields,
});

export const Route = createFileRoute("/setup")({
  head: () => ({ meta: [{ title: pageTitle("My setup") }] }),
  validateSearch: Schema.toStandardSchemaV1(SetupSearch),
  component: Setup,
});

interface Choice {
  readonly value: string;
  readonly label: string;
  readonly when: Rule.Conditions;
}

/** The conditions the page offers the switches, most specific first; "everywhere" is always one. */
const choicesOf = (
  context: ContextSearch,
  client:
    | { readonly id: string; readonly slug: string; readonly name: string; readonly signals: ReadonlyArray<string> }
    | undefined,
): ReadonlyArray<Choice> => {
  const named = client === undefined ? undefined : ContextSignal.client(client.slug);
  const signaled = [...new Set([...(client?.signals ?? []), ...contextSignalsOf(context)])].filter(
    (signal) => signal !== named,
  );
  return [
    ...(context.path === undefined
      ? []
      : [{ value: "project", label: `In ${context.path}`, when: { path: [Glob.escape(context.path)] } }]),
    // Conditions hold globs, so a path or remote is escaped to match itself alone. The server normalizes a remote
    // pattern before matching, so the remote as given matches its own repository.
    ...(context.remote === undefined
      ? []
      : [{ value: "project", label: `In ${context.remote}`, when: { gitRemote: [Glob.escape(context.remote)] } }]),
    ...(client === undefined || named === undefined
      ? []
      : [{ value: "client", label: `On ${client.name}`, when: { signals: [named] } }]),
    ...signaled.map((signal) => ({
      value: `signal:${signal}`,
      label: (client?.signals ?? []).includes(signal)
        ? `On clients with ${signal}`
        : ContextSignal.keyOf(signal) === "harness"
          ? `From ${signal.slice("harness:".length)}`
          : `With signal ${signal}`,
      when: { signals: [signal] },
    })),
    { value: "everywhere", label: "Everywhere", when: {} },
  ];
};

/** What a toggle sets: a selection entry to on, on request or off. */
interface Toggle {
  readonly entry: Selection.Entry;
  readonly state: State;
}

/** The action of the rule that puts a resource in a state. */
const actionOf: Readonly<Record<State, Rule.Action>> = { on: "add", request: "request", off: "remove" };

/** Who a step's rule is by, inside a sentence. */
const byLabel = (step: Selection.Step, names: Names): string =>
  Rule.Owner.match(step.owner, {
    Org: () => "the organization",
    Team: (team) => `team ${names.teamName(team.teamId)}`,
    User: () => (Rule.conditionCount(step.matched) === 0 ? "you, everywhere" : "another rule of yours"),
  });

/** Whether the switch can change the resource under `when`, and why not. */
const lockOf = (entry: Selection.Entry, state: State, when: Rule.Conditions, names: Names): string | undefined => {
  const enforced = entry.steps.find((step) => step.outcome === "enforced");
  if (state === "on" && enforced !== undefined) {
    return `Enforced by ${byLabel(enforced, names)}`;
  }
  // A rule of the user's more specific than the switches' conditions decides last: a new rule would change nothing.
  const deciding = entry.steps.filter((step) => step.outcome !== "offered" && step.outcome !== "blocked").at(-1);
  if (
    deciding !== undefined &&
    Rule.Owner.guards.User(deciding.owner) &&
    !Rule.sameConditions(deciding.matched, when) &&
    specificity(deciding.matched) > specificity(when)
  ) {
    return `Set by ${byLabel(deciding, names)}; change it there`;
  }
  return undefined;
};

/**
 * My setup: exactly what the signed-in user's harnesses get for a client, project and context tags, as the selection
 * view, with a switch per resource. A switch changes the user's own rule under the conditions chosen (everywhere, the
 * client, a client tag, a picked tag such as the harness's, the project) through `rules.setState`: it takes the
 * resource out of an opposite rule with the same conditions first, and adds it to the rule for its new state only if
 * this context still needs one, so rules stay one per conditions and action. Enforced items are locked. Things that
 * are off are added from the header.
 */
function Setup() {
  const names = useNames();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const dialog = useRuleDialogs();
  const clients = useQuery(Api.clients);
  const rules = useQuery(Api.rules);
  const sources = useQuery(Api.skillSources);
  const connections = useQuery(Api.connections);
  const context: ContextSearch = {
    client: search.client,
    path: search.path,
    remote: search.remote,
    signals: search.signals,
  };
  const client = clients.data?.find((candidate) => candidate.id === search.client);
  const selection = useQuery({
    ...Api.selection(requestOf(context, clients.data ?? [])),
    enabled: clients.isSuccess || clients.isError,
  });
  const choices = choicesOf(context, client);
  const choice = choices.find((candidate) => candidate.value === search.at) ?? choices[0];
  const when = choice?.when ?? {};
  useEffect(() => {
    writeStored(seenSetup, "yes");
  }, []);

  const toggle = useMutation({
    mutationFn: ({ entry, state }: Toggle) =>
      runtime.runPromise(
        Rules.setState({
          owner: Rule.Owner.cases.User.make({}),
          when,
          action: actionOf[state],
          targets: [Bundle.Item.cases.Resource.make({ resourceId: entry.resource.id })],
          at: requestOf(context, clients.data ?? []),
        }),
      ),
    meta: {
      error: {
        title: ({ entry, state }: Toggle) => `Could not set ${entry.resource.name} ${stateLabels[state].toLowerCase()}`,
      },
      invalidates: Api.ruleChanges,
    },
  });
  const pendingId = toggle.isPending ? toggle.variables.entry.resource.id : undefined;
  const where = (choice?.label ?? "Everywhere").toLowerCase();
  // What a creation flow opened here turns on, and the page to come back to.
  const fromHere: FromSetup = {
    when,
    page: { ...context, at: search.at },
  };

  return (
    <>
      <PageHeader
        title="My setup"
        description="Exactly what your harnesses get on a client, in a project and with context tags (a harness, say), and why. Set things on, on request (your harness asks you first) or off for yourself."
      >
        <div className="flex flex-wrap gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" />}>
              <Plus />
              Create
              <ChevronDown />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuGroup>
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                  Yours, and on for you {where}
                </DropdownMenuLabel>
                <DropdownMenuItem onClick={() => void navigate({ to: "/skills/new", search: { setup: fromHere } })}>
                  <PenLine />A skill
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void navigate({ to: "/servers/new", search: { setup: fromHere } })}>
                  <Server />
                  An MCP server
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => void navigate({ to: "/instructions/new", search: { setup: fromHere } })}
                >
                  <BookText />
                  Instructions
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void navigate({ to: "/prompts/new", search: { setup: fromHere } })}>
                  <MessageSquareText />A prompt
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => void navigate({ to: "/system-prompts/new", search: { setup: fromHere } })}
                >
                  <SquareTerminal />A system prompt edit
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button onClick={() => dialog.open({ rule: "new" })}>
            <Plus />
            Add to my setup
          </Button>
        </div>
      </PageHeader>
      <Card className="mb-6">
        <CardContent className="grid gap-4">
          <ContextPicker
            key={contextKey(context)}
            search={context}
            submitLabel="Show"
            onApply={(next) =>
              void navigate({
                search: (prev) => ({
                  ...prev,
                  client: next.client,
                  path: next.path,
                  remote: next.remote,
                  signals: next.signals,
                  at: undefined,
                }),
              })
            }
          />
          <div className="flex flex-wrap items-center gap-2 border-t pt-4 text-sm">
            <span className="text-muted-foreground">Switches change your rules</span>
            <SelectControl
              aria-label="When switches apply"
              size="sm"
              className="w-auto max-w-full"
              value={choice?.value ?? "everywhere"}
              onValueChange={(next) => void navigate({ search: (prev) => ({ ...prev, at: next }), replace: true })}
              options={choices.map(({ value, label }) => ({ value, label }))}
            />
          </div>
        </CardContent>
      </Card>
      <LoadAlert query={clients} what="your clients" className="mb-4" />
      <LoadAlert query={rules} what="your rules" className="mb-4" />
      <LoadAlert query={selection} what="your selection" className="mb-4" />
      {selection.isPending ? <Loading /> : null}
      {selection.data === undefined ? null : (
        <SelectionView
          selection={selection.data}
          names={names}
          whose="Your"
          sources={sources.data ?? []}
          connections={connections.data}
          control={(entry, state) => (
            <SetupSwitch
              entry={entry}
              state={state}
              where={where}
              lock={rules.isSuccess ? lockOf(entry, state, when, names) : "Loading your rules…"}
              pending={pendingId === entry.resource.id}
              onChange={(next) => toggle.mutate({ entry, state: next })}
            />
          )}
        />
      )}
      <div className="mt-8">
        <PersonalRules
          rules={rules.data}
          names={names}
          onAdd={() => dialog.open({ rule: "new" })}
          onEdit={(rule) => dialog.open({ rule })}
          onDelete={(rule) => dialog.open({ deleteRule: rule })}
        />
      </div>
      <RuleDialog
        dialogs={dialog}
        rules={(rules.data ?? []).filter((rule) => Rule.Owner.guards.User(rule.owner))}
        names={names}
        defaults={{ when }}
      />
    </>
  );
}

const stateLabels: Readonly<Record<State, string>> = { on: "On", request: "On request", off: "Off" };
const isState = (value: string): value is State => value === "on" || value === "request" || value === "off";

/** On, on request or off, for the resource under the page's conditions. */
function SetupSwitch({
  entry,
  state,
  where,
  lock,
  pending,
  onChange,
}: {
  readonly entry: Selection.Entry;
  readonly state: State;
  /** Where a change applies, in words. */
  readonly where: string;
  /** Why the switch cannot change it, if it cannot. */
  readonly lock: string | undefined;
  readonly pending: boolean;
  readonly onChange: (state: State) => void;
}) {
  return (
    <span className="flex shrink-0 items-center gap-1" title={lock}>
      {lock === undefined ? null : <Lock className="size-3 text-muted-foreground" aria-hidden />}
      <ToggleGroup
        size="sm"
        variant="outline"
        spacing={0}
        aria-label={`${entry.resource.name} ${where}`}
        value={[state]}
        disabled={lock !== undefined || pending}
        onValueChange={(next: Array<string>) => {
          const [picked] = next;
          if (picked !== undefined && isState(picked) && picked !== state) {
            onChange(picked);
          }
        }}
      >
        {(Resource.ResourceSpec.guards.SystemPrompt(entry.resource.spec)
          ? (["on", "off"] as const)
          : (["on", "request", "off"] as const)
        ).map((value) => (
          <ToggleGroupItem
            key={value}
            value={value}
            className="h-6 px-2 text-xs"
            title={lock ?? `${stateLabels[value]} ${where}`}
            aria-label={`${stateLabels[value]} ${where}`}
          >
            {value === "request" ? "Ask" : stateLabels[value]}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </span>
  );
}

/** The user's own rules, with the conditions each applies under. */
function PersonalRules({
  rules,
  names,
  onAdd,
  onEdit,
  onDelete,
}: {
  /** Absent while they load or failed to; the selection above says so. */
  readonly rules: ReadonlyArray<Rule.Rule> | undefined;
  readonly names: Names;
  readonly onAdd: () => void;
  readonly onEdit: (ruleId: string) => void;
  readonly onDelete: (ruleId: string) => void;
}) {
  const personal = (rules ?? []).filter((rule) => Rule.Owner.guards.User(rule.owner));
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="py-3">
        <CardTitle className="flex items-center gap-1.5">
          <span>Your rules</span>
          <InfoTip label="About your rules">
            What the switches and Add wrote, one rule per conditions and action. Yours come after the
            organization&apos;s and your teams&apos;; among them, the one with more conditions decides, then the deeper
            path.
          </InfoTip>
        </CardTitle>
        <CardAction>
          <Button size="sm" onClick={onAdd}>
            <Plus />
            Add a rule
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="divide-y border-t px-0">
        {rules !== undefined && personal.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">None yet.</p>
        ) : null}
        {personal.map((rule) => (
          <RuleRow
            key={rule.id}
            rule={rule}
            names={names}
            editable
            onEdit={() => onEdit(rule.id)}
            onDelete={() => onDelete(rule.id)}
          />
        ))}
      </CardContent>
    </Card>
  );
}
