import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Harness from "@agx-hub/domain/Harness";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Match from "effect/Match";
import * as Api from "#/api/Api.ts";
import { MiddleTruncate } from "#/components/middle-truncate.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { teamUiSetting, useStored } from "#/lib/local-storage.ts";
import { cn } from "cn";
import { ResourceName, resourceLabel } from "#/components/skill-name.tsx";

/** Every label the resources have, people's and agx hub's, with how many resources have it and whether only agx hub gave it. */
export const labelsOf = (
  resources: ReadonlyArray<Resource.Resource>,
): ReadonlyArray<{ readonly label: string; readonly count: number; readonly auto: boolean }> => {
  const counts = new Map<string, { readonly count: number; readonly auto: boolean }>();
  for (const resource of resources) {
    for (const label of Resource.allLabels(resource)) {
      const seen = counts.get(label) ?? { count: 0, auto: true };
      counts.set(label, { count: seen.count + 1, auto: seen.auto && !resource.labels.includes(label) });
    }
  }
  return [...counts]
    .map(([label, { count, auto }]) => ({ label, count, auto }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
};

/** Whether the signed-in user may change org-wide configuration: resources, bundles, teams, org and team rules. */
export function useManages(): boolean {
  const me = useQuery(Api.me);
  const organization = me.data?.organization ?? null;
  return organization !== null && organization.role !== "member";
}

/**
 * Whether multi-user / team UI is shown: automatically enabled once the organization has more than one member, any
 * team, or a pending invitation, or when the user opts into "always" from Settings.
 */
export function useTeamMode(): boolean {
  const me = useQuery(Api.me);
  const [preference] = useStored(teamUiSetting, "auto");
  if (preference === "always") {
    return true;
  }
  const org = me.data?.organization ?? null;
  if (org === null) {
    return false;
  }
  return (org.memberCount ?? 1) > 1 || (org.teamCount ?? 0) > 0 || (org.pendingInvitationCount ?? 0) > 0;
}

/**
 * Whether the signed-in user changes a skill source (`ownerId`, its owner; `null` for the organization's): owners and
 * admins any, members their own personal ones, as the server has it.
 */
export function useChangesSource(): (ownerId: string | null | undefined) => boolean {
  const manages = useManages();
  const me = useQuery(Api.me);
  const userId = me.data?.user.id;
  return (ownerId) => manages || (ownerId !== null && ownerId !== undefined && ownerId === userId);
}

export const kindLabels: Readonly<Record<Resource.ResourceKind, string>> = {
  mcp_server: "MCP server",
  skill: "Skill",
  instructions: "Instructions",
  prompt: "Prompt",
  system_prompt: "System prompt",
};

function KindBadge({ kind }: { readonly kind: Resource.ResourceKind }) {
  return <Badge variant="secondary">{kindLabels[kind]}</Badge>;
}

/** What each action does, as the rule editor and My setup name it. */
const actionLabels: Readonly<Record<Rule.Action, string>> = {
  add: "on",
  request: "on request",
  remove: "off",
};

export function ActionBadge({ action }: { readonly action: Rule.Action }) {
  return (
    <Badge
      variant={Match.value(action).pipe(
        Match.when("add", () => "outline" as const),
        Match.when("request", () => "secondary" as const),
        Match.when("remove", () => "destructive" as const),
        Match.exhaustive,
      )}
    >
      {actionLabels[action]}
    </Badge>
  );
}

/** A tool policy in a few words: `ask for every tool; read-only: allow; push: block`, or `nothing tightened`. */
export const policyText = (policy: Resource.McpServerPolicy): string => {
  const ann = policy.annotations;
  const annotations: Array<string> = [];
  if (ann?.readOnly !== undefined) {
    annotations.push(`read-only: ${ann.readOnly}`);
  }
  if (ann?.write !== undefined) {
    annotations.push(`write: ${ann.write}`);
  }
  if (ann?.destructive !== undefined) {
    annotations.push(`destructive: ${ann.destructive}`);
  }
  const tools = Object.entries(policy.tools).map(([tool, value]) => `${tool}: ${value}`);
  const floor = policy.default === "allow" ? [] : [`${policy.default} for every tool`];
  const parts = [...floor, ...annotations, ...tools];
  return parts.length === 0 ? "nothing tightened" : parts.join("; ");
};

/** How a tightening key is displayed: `all MCP servers` for `*`, `label:<l>`, or the server's name. */
export const tighteningTargetLabel = (key: string, names: Names): string =>
  key === "*"
    ? "all MCP servers"
    : key.startsWith("label:")
      ? `servers labeled ${key.slice("label:".length)}`
      : names.resourceName(key);

/** When a time-limited rule stops applying. */
export function ExpiryBadge({ expiresAt }: { readonly expiresAt: DateTime.Utc | null }) {
  return expiresAt === null ? null : (
    <Badge variant="outline" className="font-normal" title="A time-limited grant: the rule stops applying then">
      until {DateTime.format(expiresAt, { dateStyle: "medium", timeStyle: "short" })}
    </Badge>
  );
}

/** What each cascade mode does for the members it reaches. */
export const modeDetails: Readonly<Record<Rule.CascadeMode, string>> = {
  enforce: "Always on; members cannot turn it off",
  default: "On; members may turn it off",
  optional: "Off; members may turn it on",
};

export function ModeBadge({ mode }: { readonly mode: Rule.CascadeMode }) {
  return <Badge variant={mode === "enforce" ? "default" : "outline"}>{mode}</Badge>;
}

/** Whether a rule of this owner may carry a cascade mode other than `default`. */
export const cascades = (owner: Rule.Owner): boolean => Rule.Owner.isAnyOf(["Org", "Team"])(owner);

/** How specific conditions are, as the server orders rules of one owner: how many, then the deepest pattern. */
export const specificity = (when: Rule.Conditions): number => {
  const depth = Math.max(
    0,
    ...[...(when.path ?? []), ...(when.gitRemote ?? [])].map(
      (pattern) => pattern.split("/").filter((segment) => segment.length > 0).length,
    ),
  );
  return Rule.conditionCount(when) * 1000 + depth;
};

/** How rules' signal conditions group signals, for the descriptions of signal fields. */
export const signalGroupsHint =
  "Signals with the same key (harness:codex, harness:opencode) match any of them; signals with different keys must all match; signals without a key (work, server) are one group.";

/** A condition's parts as text: each signal group (`harness: codex | opencode`), then paths and remotes. */
const conditionParts = (
  when: Rule.Conditions,
): ReadonlyArray<{ readonly key: string; readonly label: string; readonly values: ReadonlyArray<string> }> => [
  ...ContextSignal.groups(when.signals ?? []).map((group) => ({
    key: `signals:${group.key}`,
    label: group.key,
    values: group.key === "" ? group.signals : group.signals.map((signal) => signal.slice(group.key.length + 1)),
  })),
  ...((when.path ?? []).length === 0 ? [] : [{ key: "path", label: "path", values: when.path ?? [] }]),
  ...((when.gitRemote ?? []).length === 0 ? [] : [{ key: "gitRemote", label: "remote", values: when.gitRemote ?? [] }]),
];

/** Conditions in a few words: `harness codex | opencode, path /w/*`; "" for none. */
export const conditionsText = (when: Rule.Conditions): string =>
  conditionParts(when)
    .map((part) => `${part.label === "" ? "" : `${part.label} `}${part.values.join(" | ")}`)
    .join(", ");

/**
 * A rule's conditions as compact chips, one per signal group and per kind (`harness: codex | opencode`, `work | server`,
 * `path: /work/acme/**`); "always" without any (or omitted when `emptyLabel` is `null`).
 */
export function ConditionChips({
  when,
  emptyLabel = "always",
  className,
}: {
  readonly when: Rule.Conditions;
  readonly emptyLabel?: string | null | undefined;
  readonly className?: string | undefined;
}) {
  const parts = conditionParts(when);
  if (parts.length === 0 && emptyLabel === null) {
    return null;
  }
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-1", className)}>
      {parts.length === 0 ? (
        <Badge variant="secondary">{emptyLabel}</Badge>
      ) : (
        parts.map((part) => {
          const text = part.values.join(" | ");
          return (
            <Badge
              key={part.key}
              variant="secondary"
              className="max-w-full font-mono"
              title={`${part.label === "" ? "" : `${part.label}: `}${text}`}
            >
              {part.label === "" ? null : <span className="text-muted-foreground">{part.label}:</span>}
              <MiddleTruncate text={text} />
            </Badge>
          );
        })
      )}
    </span>
  );
}

/**
 * The context signals a signal field suggests: those agx hub has seen (harnesses, clients, requests), the known
 * harnesses as `harness:<name>`, and the user's clients' signals.
 */
export function useContextSignals(): ReadonlyArray<string> {
  const known = useQuery(Api.contextSignals);
  const clients = useQuery(Api.clients);
  return ContextSignal.union(
    (known.data ?? []).map((known) => known.signal),
    Harness.known.map(ContextSignal.harness),
    (clients.data ?? []).flatMap(ContextSignal.ofClient),
  );
}

/** The names of what configuration refers to by ID, falling back to the ID while it is unknown. */
export function useNames() {
  const resources = useQuery(Api.resources);
  const bundles = useQuery(Api.bundles);
  const contexts = useQuery(Api.contexts);
  const teams = useQuery(Api.teams);
  const clients = useQuery(Api.clients);
  const resourceName = (id: string) => resources.data?.find((resource) => resource.id === id)?.name ?? id;
  const bundleName = (id: string) => bundles.data?.find((bundle) => bundle.id === id)?.name ?? id;
  const contextName = (id: string) => contexts.data?.find((context) => context.id === id)?.name ?? id;
  const teamName = (id: string) => teams.data?.find((team) => team.id === id)?.name ?? id;
  const clientName = (id: string) => clients.data?.find((client) => client.id === id)?.name ?? id;
  const contextSignals = useContextSignals();
  const labels = labelsOf(resources.data ?? []);
  const labelCount = (label: string) => labels.find((candidate) => candidate.label === label)?.count ?? 0;

  const ownerLabel = (owner: Rule.Owner) =>
    Rule.Owner.match(owner, {
      Org: () => "Organization",
      Team: (team) => `Team ${teamName(team.teamId)}`,
      User: () => "You",
    });

  return {
    /** Whether the resources and bundles are loaded, so an item's kind is known. */
    loaded: resources.isSuccess && bundles.isSuccess,
    resources: resources.data ?? [],
    bundles: bundles.data ?? [],
    contexts: contexts.data ?? [],
    teams: teams.data ?? [],
    clients: clients.data ?? [],
    labels,
    labelCount,
    resourceName,
    bundleName,
    contextName,
    teamName,
    clientName,
    contextSignals,
    ownerLabel,
  };
}

export type Names = ReturnType<typeof useNames>;

/** A resource or bundle as a short line: which it is, and its name. */
export function ItemLabel({ item, names }: { readonly item: Bundle.Item; readonly names: Names }) {
  return Bundle.Item.match(item, {
    Resource: (ref) => {
      const resource = names.resources.find((candidate) => candidate.id === ref.resourceId);
      return (
        <span className="inline-flex max-w-full min-w-0 items-center gap-2">
          {resource === undefined ? (
            <Badge variant="destructive">missing</Badge>
          ) : (
            <KindBadge kind={Resource.kindOf(resource.spec)} />
          )}
          {resource === undefined ? (
            <span className="truncate font-medium">{ref.resourceId}</span>
          ) : (
            <ResourceName resource={resource} className="truncate font-medium" />
          )}
          <span className="truncate font-mono text-xs text-muted-foreground max-sm:hidden">{ref.resourceId}</span>
          {ref.connection === undefined ? null : (
            <Badge variant="outline" className="font-mono">
              {ref.connection}
            </Badge>
          )}
        </span>
      );
    },
    Bundle: (ref) => {
      const bundle = names.bundles.find((candidate) => candidate.id === ref.bundleId);
      return (
        <span className="inline-flex max-w-full min-w-0 items-center gap-2">
          <Badge variant={bundle === undefined ? "destructive" : "outline"}>
            {bundle === undefined ? "Missing bundle" : "Bundle"}
          </Badge>
          <span className="truncate font-medium">{bundle?.name ?? ref.bundleId}</span>
          <span className="truncate font-mono text-xs text-muted-foreground max-sm:hidden">{ref.bundleId}</span>
        </span>
      );
    },
    Label: ({ label }) => (
      <span className="inline-flex max-w-full min-w-0 items-center gap-2">
        <Badge variant="outline">Label</Badge>
        <span className="truncate font-mono font-medium">{label}</span>
        <span className="truncate text-xs text-muted-foreground max-sm:hidden">
          {names.labelCount(label)} resource{names.labelCount(label) === 1 ? "" : "s"} now
        </span>
      </span>
    ),
  });
}

/** A target's key among a rule's targets: `itemKey`, and for a resource its connection too. */
export const targetKey = (item: Bundle.Item): string =>
  Bundle.Item.guards.Resource(item) && item.connection !== undefined
    ? `${itemKey(item)}@${item.connection}`
    : itemKey(item);

/** One target as a compact clickable chip: a resource by name (a skill as invoked) with its connection, a bundle, or a label. */
function TargetChip({
  item,
  names,
  highlight = false,
  showPrefix = true,
}: {
  readonly item: Bundle.Item;
  readonly names: Names;
  /** The target the list is about (a resource's Who gets it). */
  readonly highlight?: boolean | undefined;
  /** Whether to prefix bundle/label chips with "bundle" / "label" (omitted when grouped under a heading). */
  readonly showPrefix?: boolean | undefined;
}) {
  const variant = highlight ? "default" : "outline";
  return Bundle.Item.match(item, {
    Resource: (ref) => {
      const resource = names.resources.find((candidate) => candidate.id === ref.resourceId);
      const body = (
        <>
          {resource === undefined ? (
            <span className="truncate text-destructive">missing {ref.resourceId}</span>
          ) : (
            <ResourceName resource={resource} className="truncate" />
          )}
          {ref.connection === undefined ? null : (
            <span className="font-mono text-muted-foreground">@{ref.connection}</span>
          )}
        </>
      );
      if (resource === undefined) {
        return (
          <Badge variant={variant} className="max-w-64 font-normal">
            {body}
          </Badge>
        );
      }
      return Resource.ResourceSpec.guards.McpServer(resource.spec) ? (
        <Badge
          variant={variant}
          className="max-w-64 font-normal"
          render={<Link to="/servers/$resourceId" params={{ resourceId: resource.id }} search={{}} />}
        >
          {body}
        </Badge>
      ) : (
        <Badge
          variant={variant}
          className="max-w-64 font-normal"
          render={<Link to="/catalog/$resourceId" params={{ resourceId: resource.id }} search={{}} />}
        >
          {body}
        </Badge>
      );
    },
    Bundle: (ref) => {
      const bundle = names.bundles.find((candidate) => candidate.id === ref.bundleId);
      const body = (
        <>
          {showPrefix ? <span className="text-muted-foreground">bundle</span> : null}
          <span className={cn("truncate", bundle === undefined && "text-destructive")}>
            {bundle?.name ?? ref.bundleId}
          </span>
        </>
      );
      return bundle === undefined ? (
        <Badge variant={variant} className="max-w-64 font-normal">
          {body}
        </Badge>
      ) : (
        <Badge
          variant={variant}
          className="max-w-64 font-normal"
          render={<Link to="/bundles/$bundleId" params={{ bundleId: bundle.id }} search={{}} />}
        >
          {body}
        </Badge>
      );
    },
    Label: ({ label }) => {
      const count = names.labelCount(label);
      return (
        <Badge
          variant={variant}
          className="max-w-64 font-normal"
          title={`${count} resource${count === 1 ? "" : "s"} now`}
        >
          {showPrefix ? <span className="text-muted-foreground">label</span> : null}
          <span className="truncate font-mono">{label}</span>
          <span className="text-muted-foreground">{count}</span>
        </Badge>
      );
    },
  });
}

/** A rule's or bundle's targets as chips; `highlight` marks the ones equal to it. */
export function TargetChips({
  targets,
  names,
  highlight,
  showPrefix = true,
  className,
}: {
  readonly targets: ReadonlyArray<Bundle.Item>;
  readonly names: Names;
  readonly highlight?: Bundle.Item | undefined;
  readonly showPrefix?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-1", className)}>
      {targets.map((item) => (
        <TargetChip
          key={targetKey(item)}
          item={item}
          names={names}
          highlight={highlight !== undefined && itemKey(highlight) === itemKey(item)}
          showPrefix={showPrefix}
        />
      ))}
    </span>
  );
}

/** The value an item has in a select: its kind and ID, so resources and bundles of the same ID stay apart. */
export const itemKey = (item: Bundle.Item): string =>
  Bundle.Item.match(item, {
    Resource: (ref) => `resource:${ref.resourceId}`,
    Bundle: (ref) => `bundle:${ref.bundleId}`,
    Label: (ref) => `label:${ref.label}`,
  });

/** Every resource, bundle and label as an item, keyed for a select. */
export const itemChoices = (
  resources: ReadonlyArray<Resource.Resource>,
  bundles: ReadonlyArray<Bundle.Bundle>,
): ReadonlyArray<Bundle.Item> => [
  ...resources.map((resource) => Bundle.Item.cases.Resource.make({ resourceId: resource.id })),
  ...bundles.map((bundle) => Bundle.Item.cases.Bundle.make({ bundleId: bundle.id })),
  ...labelsOf(resources).map(({ label }) => Bundle.Item.cases.Label.make({ label })),
];

export const outcomeVariant = (outcome: Selection.Outcome) =>
  Match.value(outcome).pipe(
    Match.when("removed", () => "destructive" as const),
    Match.when("blocked", () => "destructive" as const),
    Match.when("enforced", () => "default" as const),
    Match.when("requestable", () => "outline" as const),
    Match.orElse(() => "secondary" as const),
  );

/** An item as plain text: a resource as it is shown (a skill as invoked), a bundle by name, a label as itself. */
export const itemText = (item: Bundle.Item, names: Names): string =>
  Bundle.Item.match(item, {
    Resource: (ref) => {
      const resource = names.resources.find((candidate) => candidate.id === ref.resourceId);
      return resource === undefined ? ref.resourceId : resourceLabel(resource);
    },
    Bundle: (ref) => `bundle ${names.bundleName(ref.bundleId)}`,
    Label: (ref) => `label ${ref.label}`,
  });

/** A rule in a few words, for a button's accessible name: `"Work stack": GitHub on when path /w/*`. */
export const ruleText = (rule: Rule.Rule, names: Names): string => {
  const conditions = conditionsText(rule.when);
  const lists = Rule.lists
    .filter((list) => rule[list].length > 0)
    .map(
      (list) =>
        `${rule[list].map((target) => itemText(target, names)).join(", ")} ${actionLabels[Rule.actionOf[list]]}`,
    );
  const contextPart = rule.contextId === null ? "" : ` in ${names.contextName(rule.contextId)}`;
  const body = lists.length > 0 ? lists.join("; ") : "policy tightening";
  return `${rule.name}: ${body}${contextPart}${conditions === "" ? "" : ` when ${conditions}`}`;
};
