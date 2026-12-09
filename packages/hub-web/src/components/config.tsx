import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Harness from "@agx-hub/domain/Harness";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import { useQuery } from "@tanstack/react-query";
import * as DateTime from "effect/DateTime";
import * as Match from "effect/Match";
import * as Api from "#/api/Api.ts";
import { MiddleTruncate } from "#/components/middle-truncate.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { cn } from "cn";
import { ResourceName, resourceLabel } from "#/components/skill-name.tsx";

/** Every tag the resources have, people's and agx hub's, with how many resources have it and whether only agx hub gave it. */
export const tagsOf = (
  resources: ReadonlyArray<Resource.Resource>,
): ReadonlyArray<{ readonly tag: string; readonly count: number; readonly auto: boolean }> => {
  const counts = new Map<string, { readonly count: number; readonly auto: boolean }>();
  for (const resource of resources) {
    for (const tag of Resource.allTags(resource)) {
      const seen = counts.get(tag) ?? { count: 0, auto: true };
      counts.set(tag, { count: seen.count + 1, auto: seen.auto && !resource.tags.includes(tag) });
    }
  }
  return [...counts]
    .map(([tag, { count, auto }]) => ({ tag, count, auto }))
    .toSorted((a, b) => a.tag.localeCompare(b.tag));
};

/** Whether the signed-in user may change org-wide configuration: resources, bundles, teams, org and team rules. */
export function useManages(): boolean {
  const me = useQuery(Api.me);
  const organization = me.data?.organization ?? null;
  return organization !== null && organization.role !== "member";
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

/** A tool policy in a few words: `ask for every tool; push: block`, or `as the server says` for no change. */
export const policyText = (policy: Resource.McpServerPolicy): string => {
  const tools = Object.entries(policy.tools).map(([tool, value]) => `${tool}: ${value}`);
  const floor = policy.default === "allow" ? [] : [`${policy.default} for every tool`];
  const parts = [...floor, ...tools];
  return parts.length === 0 ? "nothing tightened" : parts.join("; ");
};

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

/** How rules' tag conditions group tags, for the descriptions of tag fields. */
export const tagGroupsHint =
  "Tags with the same key (harness:codex, harness:opencode) match any of them; tags with different keys must all match; tags without a key (work, server) are one group.";

/** A condition's parts as text: each tag group (`harness: codex | opencode`), then paths and remotes. */
const conditionParts = (
  when: Rule.Conditions,
): ReadonlyArray<{ readonly key: string; readonly label: string; readonly values: ReadonlyArray<string> }> => [
  ...ContextTag.groups(when.tags ?? []).map((group) => ({
    key: `tags:${group.key}`,
    label: group.key,
    values: group.key === "" ? group.tags : group.tags.map((tag) => tag.slice(group.key.length + 1)),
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
 * A rule's conditions as compact chips, one per tag group and per kind (`harness: codex | opencode`, `work | server`,
 * `path: /work/acme/**`); "always" without any.
 */
export function ConditionChips({
  when,
  className,
}: {
  readonly when: Rule.Conditions;
  readonly className?: string | undefined;
}) {
  const parts = conditionParts(when);
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-1", className)}>
      {parts.length === 0 ? (
        <Badge variant="secondary">always</Badge>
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
 * The context tags a tag field suggests: those agx hub has seen (harnesses, clients, requests), the known
 * harnesses as `harness:<name>`, and the user's clients' tags.
 */
export function useContextTags(): ReadonlyArray<string> {
  const known = useQuery(Api.contextTags);
  const clients = useQuery(Api.clients);
  return ContextTag.union(
    (known.data ?? []).map((known) => known.tag),
    Harness.known.map(ContextTag.harness),
    (clients.data ?? []).flatMap(ContextTag.ofClient),
  );
}

/** The names of what configuration refers to by ID, falling back to the ID while it is unknown. */
export function useNames() {
  const resources = useQuery(Api.resources);
  const bundles = useQuery(Api.bundles);
  const teams = useQuery(Api.teams);
  const clients = useQuery(Api.clients);
  const resourceName = (id: string) => resources.data?.find((resource) => resource.id === id)?.name ?? id;
  const bundleName = (id: string) => bundles.data?.find((bundle) => bundle.id === id)?.name ?? id;
  const teamName = (id: string) => teams.data?.find((team) => team.id === id)?.name ?? id;
  const clientName = (id: string) => clients.data?.find((client) => client.id === id)?.name ?? id;
  const contextTags = useContextTags();
  const tags = tagsOf(resources.data ?? []);
  const tagCount = (tag: string) => tags.find((candidate) => candidate.tag === tag)?.count ?? 0;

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
    teams: teams.data ?? [],
    clients: clients.data ?? [],
    tags,
    tagCount,
    resourceName,
    bundleName,
    teamName,
    clientName,
    contextTags,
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
    Tag: ({ tag }) => (
      <span className="inline-flex max-w-full min-w-0 items-center gap-2">
        <Badge variant="outline">Tag</Badge>
        <span className="truncate font-mono font-medium">{tag}</span>
        <span className="truncate text-xs text-muted-foreground max-sm:hidden">
          {names.tagCount(tag)} resource{names.tagCount(tag) === 1 ? "" : "s"} now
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

/** One target as a compact chip: a resource by name (a skill as invoked) with its connection, a bundle, a tag. */
function TargetChip({
  item,
  names,
  highlight = false,
}: {
  readonly item: Bundle.Item;
  readonly names: Names;
  /** The target the list is about (a resource's Who gets it). */
  readonly highlight?: boolean | undefined;
}) {
  const content = Bundle.Item.match(item, {
    Resource: (ref) => {
      const resource = names.resources.find((candidate) => candidate.id === ref.resourceId);
      return (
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
    },
    Bundle: (ref) => {
      const bundle = names.bundles.find((candidate) => candidate.id === ref.bundleId);
      return (
        <>
          <span className="text-muted-foreground">bundle</span>
          <span className={cn("truncate", bundle === undefined && "text-destructive")}>
            {bundle?.name ?? ref.bundleId}
          </span>
        </>
      );
    },
    Tag: ({ tag }) => (
      <>
        <span className="text-muted-foreground">tag</span>
        <span className="truncate font-mono">{tag}</span>
      </>
    ),
  });
  return (
    <Badge variant={highlight ? "default" : "outline"} className="max-w-64 font-normal">
      {content}
    </Badge>
  );
}

/** A rule's targets as chips; `highlight` marks the ones equal to it. */
export function TargetChips({
  targets,
  names,
  highlight,
  className,
}: {
  readonly targets: ReadonlyArray<Bundle.Item>;
  readonly names: Names;
  readonly highlight?: Bundle.Item | undefined;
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
    Tag: (ref) => `tag:${ref.tag}`,
  });

/** Every resource, bundle and tag as an item, keyed for a select. */
export const itemChoices = (
  resources: ReadonlyArray<Resource.Resource>,
  bundles: ReadonlyArray<Bundle.Bundle>,
): ReadonlyArray<Bundle.Item> => [
  ...resources.map((resource) => Bundle.Item.cases.Resource.make({ resourceId: resource.id })),
  ...bundles.map((bundle) => Bundle.Item.cases.Bundle.make({ bundleId: bundle.id })),
  ...tagsOf(resources).map(({ tag }) => Bundle.Item.cases.Tag.make({ tag })),
];

export const outcomeVariant = (outcome: Selection.Outcome) =>
  Match.value(outcome).pipe(
    Match.when("removed", () => "destructive" as const),
    Match.when("blocked", () => "destructive" as const),
    Match.when("enforced", () => "default" as const),
    Match.when("requestable", () => "outline" as const),
    Match.orElse(() => "secondary" as const),
  );

/** An item as plain text: a resource as it is shown (a skill as invoked), a bundle by name, a tag as itself. */
export const itemText = (item: Bundle.Item, names: Names): string =>
  Bundle.Item.match(item, {
    Resource: (ref) => {
      const resource = names.resources.find((candidate) => candidate.id === ref.resourceId);
      return resource === undefined ? ref.resourceId : resourceLabel(resource);
    },
    Bundle: (ref) => `bundle ${names.bundleName(ref.bundleId)}`,
    Tag: (ref) => `tag ${ref.tag}`,
  });

/** A rule in a few words, for a button's accessible name: `GitHub, tag work on; Jira off when path /w/*`. */
export const ruleText = (rule: Rule.Rule, names: Names): string => {
  const conditions = conditionsText(rule.when);
  const lists = Rule.lists
    .filter((list) => rule[list].length > 0)
    .map(
      (list) =>
        `${rule[list].map((target) => itemText(target, names)).join(", ")} ${actionLabels[Rule.actionOf[list]]}`,
    );
  return `${lists.join("; ")}${conditions === "" ? "" : ` when ${conditions}`}`;
};
