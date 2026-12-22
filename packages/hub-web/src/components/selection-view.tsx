/**
 * What a selection serves, laid out as a harness gets it: MCP servers with their connection state, skills grouped by
 * source, the instructions as the one document they make, then prompts; what is on request (listed by name, used once
 * the user allows it); and, folded, what rules left off. Each resource carries a short "why" (the rule that decided
 * it), which opens the full list of steps and, for a server whose tool policy rules tightened, where it came from.
 */
import * as Resource from "@agx-hub/domain/Resource";
import * as Selection from "@agx-hub/domain/Selection";
import type * as Credential from "@agx-hub/domain/Credential";
import * as Skill from "@agx-hub/domain/Skill";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { kindLabels } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ConnectionState } from "#/components/connection-state.tsx";
import { hostOf } from "#/components/server-labels.ts";
import { ResourceName, SkillName } from "#/components/skill-name.tsx";
import { MarkdownView } from "#/components/skills.tsx";
import { TagBadges } from "#/components/tags.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Card } from "#/components/ui/card.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "#/components/ui/collapsible.tsx";
import { cn } from "cn";
import { issueKey, issueText, Why, whyText } from "#/components/selection-why.tsx";
import { modeLabels, targetLabels } from "#/components/system-prompt-edit.ts";
import type { State } from "#/components/selection-why.tsx";

/** Something to change a resource with, at the end of its row (My setup's switches). */
type Control = (entry: Selection.Entry, state: State) => ReactNode;

function Section({
  title,
  count,
  actions,
  children,
}: {
  readonly title: string;
  readonly count: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-2">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium">
          {title} <span className="font-normal text-muted-foreground">{count}</span>
        </h2>
        <div className="ml-auto">{actions}</div>
      </div>
      {children}
    </section>
  );
}

/** A resource on one line: its name (a link), a quieter detail, an extra (state), and the why. */
function Row({
  entry,
  state,
  names,
  name,
  detail,
  extra,
  control,
}: {
  readonly entry: Selection.Entry;
  readonly state: State;
  readonly names: Names;
  readonly name?: ReactNode;
  readonly detail?: ReactNode;
  readonly extra?: ReactNode;
  readonly control?: Control | undefined;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-sm">
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        {name ?? <ResourceLink resource={entry.resource} />}
        {detail === undefined ? null : (
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{detail}</span>
        )}
      </span>
      {extra}
      {entry.tightenings.length === 0 ? null : (
        <Badge variant="outline" className="font-normal" title="Rules tighten its tool policy here; see why">
          tightened
        </Badge>
      )}
      <Why entry={entry} state={state} names={names} />
      {control?.(entry, state)}
    </div>
  );
}

function ResourceLink({ resource, className }: { readonly resource: Resource.Resource; readonly className?: string }) {
  return Resource.ResourceSpec.guards.McpServer(resource.spec) ? (
    <Link
      to="/servers/$resourceId"
      params={{ resourceId: resource.id }}
      search={{}}
      className={cn("min-w-0 shrink-0 truncate font-medium hover:underline", className)}
    >
      <ResourceName resource={resource} />
    </Link>
  ) : (
    <Link
      to="/catalog/$resourceId"
      params={{ resourceId: resource.id }}
      search={{}}
      className={cn("min-w-0 shrink-0 truncate font-medium hover:underline", className)}
    >
      <ResourceName resource={resource} />
    </Link>
  );
}

const ofKind = (entries: ReadonlyArray<Selection.Entry>, kind: Resource.ResourceKind) =>
  entries.filter((entry) => Resource.kindOf(entry.resource.spec) === kind);

/**
 * Where an instructions resource (or a system prompt edit) goes among its kind: by its `order` once resources have one, then by ID
 * (the selection's own order).
 */
const decodeOrder = Schema.decodeUnknownOption(Schema.Struct({ order: Schema.Finite }));
const orderOf = (resource: Resource.Resource): number =>
  Option.match(decodeOrder(resource.spec), { onNone: () => 0, onSome: ({ order }) => order });

export function SelectionView({
  selection,
  names,
  whose,
  sources,
  connections,
  control,
}: {
  readonly selection: Selection.Selection;
  readonly names: Names;
  /** "Your" or "Their", for the teams line. */
  readonly whose: string;
  readonly sources: ReadonlyArray<Skill.SkillSource>;
  /** The signed-in user's connections; absent when the selection is someone else's. */
  readonly connections: ReadonlyArray<Credential.ServerConnections> | undefined;
  readonly control?: Control | undefined;
}) {
  const servers = ofKind(selection.selected, "mcp_server");
  const skills = ofKind(selection.selected, "skill");
  const instructions = ofKind(selection.selected, "instructions").toSorted(
    (a, b) => orderOf(a.resource) - orderOf(b.resource) || a.resource.id.localeCompare(b.resource.id),
  );
  const prompts = ofKind(selection.selected, "prompt");
  const systemPrompts = ofKind(selection.selected, "system_prompt").toSorted(
    (a, b) => orderOf(a.resource) - orderOf(b.resource) || a.resource.id.localeCompare(b.resource.id),
  );
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{whose} teams, in order:</span>
        {selection.teams.length === 0 ? <span>none</span> : null}
        {selection.teams.map((team) => (
          <Badge key={team.id} variant="secondary">
            {team.name}
          </Badge>
        ))}
        {selection.signals.length === 0 ? null : (
          <>
            <span className="text-muted-foreground">· signals:</span>
            {selection.signals.map((signal) => (
              <Badge key={signal} variant="outline" className="font-mono font-normal">
                {signal}
              </Badge>
            ))}
          </>
        )}
        <span className="ml-auto text-xs text-muted-foreground">
          {servers.length} servers · {skills.length} skills · {instructions.length} instructions · {prompts.length}{" "}
          prompts{systemPrompts.length === 0 ? "" : ` · ${systemPrompts.length} system prompt edits`}
        </span>
      </div>
      {selection.issues.length === 0 ? null : (
        <Alert>
          <AlertTitle>Some of this selection does not resolve as it stands</AlertTitle>
          <AlertDescription>
            <ul className="grid gap-1">
              {selection.issues.map((issue) => (
                <li key={issueKey(issue)}>{issueText(issue, names)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {selection.selected.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-sm text-muted-foreground">
          Nothing is selected for this context.
        </p>
      ) : null}
      {servers.length === 0 ? null : (
        <Section title="MCP servers" count={servers.length}>
          <Card className="gap-0 divide-y py-0">
            {servers.map((entry) => {
              const server = Resource.mcpServerSpecOf(entry.resource.spec);
              return (
                <Row
                  key={entry.resource.id}
                  entry={entry}
                  state="on"
                  names={names}
                  control={control}
                  detail={server === undefined ? undefined : hostOf(server.url)}
                  extra={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      {entry.connections.map((connection) => (
                        <ConnectionState
                          key={connection}
                          server={connections?.find((candidate) => candidate.resourceId === entry.resource.id)}
                          connection={connection}
                        />
                      ))}
                    </span>
                  }
                />
              );
            })}
          </Card>
        </Section>
      )}
      {skills.length === 0 ? null : (
        <SkillGroups entries={skills} sources={sources} issues={selection.issues} names={names} control={control} />
      )}
      {instructions.length === 0 ? null : (
        <Section title="Instructions" count={`${instructions.length}, served as one document in this order`}>
          <Card className="gap-0 divide-y divide-dashed py-0">
            {instructions.map((entry) => (
              <InstructionsBlock key={entry.resource.id} entry={entry} names={names} control={control} />
            ))}
          </Card>
        </Section>
      )}
      {(["base", "host"] as const).map((target) => {
        const edits = systemPrompts.filter(
          (entry) =>
            Resource.ResourceSpec.guards.SystemPrompt(entry.resource.spec) && entry.resource.spec.target === target,
        );
        return edits.length === 0 ? null : (
          <Section
            key={target}
            title={`System prompt edits: ${targetLabels[target].toLowerCase()}`}
            count={`${edits.length}, applied by agx launchers in this order`}
          >
            <Card className="gap-0 divide-y py-0">
              {edits.map((entry) => (
                <Row
                  key={entry.resource.id}
                  entry={entry}
                  state="on"
                  names={names}
                  control={control}
                  detail={
                    Resource.ResourceSpec.guards.SystemPrompt(entry.resource.spec)
                      ? modeLabels[entry.resource.spec.mode]
                      : undefined
                  }
                />
              ))}
            </Card>
          </Section>
        );
      })}
      {prompts.length === 0 ? null : (
        <Section title="Prompts" count={prompts.length}>
          <Card className="gap-0 divide-y py-0">
            {prompts.map((entry) => (
              <Row
                key={entry.resource.id}
                entry={entry}
                state="on"
                names={names}
                control={control}
                detail={
                  Resource.ResourceSpec.guards.Prompt(entry.resource.spec)
                    ? entry.resource.spec.arguments.map((argument) => argument.name).join(", ")
                    : undefined
                }
              />
            ))}
          </Card>
        </Section>
      )}
      {selection.requestable.length === 0 ? null : (
        <Section
          title="On request"
          count={`${selection.requestable.length}, listed by name; the harness asks you before using one`}
        >
          <Card className="gap-0 divide-y py-0">
            {selection.requestable.map((entry) => (
              <Row
                key={entry.resource.id}
                entry={entry}
                state="request"
                names={names}
                control={control}
                detail={
                  Resource.ResourceSpec.guards.McpServer(entry.resource.spec)
                    ? hostOf(entry.resource.spec.url)
                    : kindLabels[Resource.kindOf(entry.resource.spec)]
                }
              />
            ))}
          </Card>
        </Section>
      )}
      <Excluded entries={selection.excluded} names={names} control={control} />
    </div>
  );
}

function InstructionsBlock({
  entry,
  names,
  control,
}: {
  readonly entry: Selection.Entry;
  readonly names: Names;
  readonly control: Control | undefined;
}) {
  const content = Resource.instructionsContentOf(entry.resource.spec);
  return (
    <div className="grid gap-1 px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <ResourceLink resource={entry.resource} className="max-w-full text-sm" />
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <Why entry={entry} state="on" names={names} />
          {control?.(entry, "on")}
        </span>
      </div>
      {content.trim() === "" ? (
        <p className="text-sm text-muted-foreground italic">Empty: adds nothing.</p>
      ) : (
        <div className="min-w-0 [&>div>:first-child]:mt-0 [&>div>:last-child]:mb-0">
          <MarkdownView markdown={content.trim()} />
        </div>
      )}
    </div>
  );
}

interface SkillGroup {
  readonly key: string;
  readonly sourceId: Skill.SkillSourceId | null;
  readonly name: string;
  readonly entries: ReadonlyArray<Selection.Entry>;
}

const groupSkills = (
  entries: ReadonlyArray<Selection.Entry>,
  sources: ReadonlyArray<Skill.SkillSource>,
): ReadonlyArray<SkillGroup> => {
  const groups = new Map<string, SkillGroup>();
  for (const entry of entries) {
    const linked = Resource.skillSpecOf(entry.resource.spec)?.sourceId ?? null;
    // A skill resource links its source by the source's ID, the same slug.
    const sourceId = linked === null ? null : Skill.SkillSourceId.make(linked);
    const key = sourceId ?? "";
    const group = groups.get(key) ?? {
      key,
      sourceId,
      name:
        sourceId === null
          ? "Not linked to a source"
          : (sources.find((source) => source.id === sourceId)?.name ?? sourceId),
      entries: [],
    };
    groups.set(key, { ...group, entries: [...group.entries, entry] });
  }
  return [...groups.values()].toSorted((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
};

/**
 * Selected skills, one group per source: a small header (the source, its count, and the reason every skill of it
 * shares, if one does), then a compact row per skill as harnesses invoke it.
 */
function SkillGroups({
  entries,
  sources,
  issues,
  names,
  control,
}: {
  readonly entries: ReadonlyArray<Selection.Entry>;
  readonly sources: ReadonlyArray<Skill.SkillSource>;
  readonly issues: ReadonlyArray<Selection.Issue>;
  readonly names: Names;
  readonly control: Control | undefined;
}) {
  const groups = groupSkills(entries, sources);
  const shadowedBy = (resourceId: string) =>
    issues.find(
      (issue): issue is Extract<Selection.Issue, { readonly _tag: "SkillNameConflict" }> =>
        Selection.Issue.guards.SkillNameConflict(issue) && issue.resourceId === resourceId,
    )?.keptBy;
  return (
    <Section
      title="Skills"
      count={`${entries.length} from ${groups.length} ${groups.length === 1 ? "source" : "sources"}`}
    >
      <Card className="gap-0 py-0">
        {groups.map((group) => {
          const whys = new Set(group.entries.map((entry) => whyText(entry, "on", names)));
          const shared = whys.size === 1 ? group.entries[0] : undefined;
          return (
            <div key={group.key} className="border-b last:border-b-0">
              <div className="flex items-center gap-2 bg-muted/40 px-3 py-1 text-xs">
                {group.sourceId === null ? (
                  <span className="truncate font-medium">{group.name}</span>
                ) : (
                  <Link
                    to="/skills/$sourceId"
                    params={{ sourceId: group.sourceId }}
                    search={{}}
                    className="truncate font-medium hover:underline"
                  >
                    {group.name}
                  </Link>
                )}
                <span className="text-muted-foreground">{group.entries.length}</span>
                <span className="ml-auto" />
                {shared === undefined ? null : <Why entry={shared} state="on" names={names} />}
              </div>
              <ul className="divide-y divide-border/60">
                {group.entries
                  .map((entry) => {
                    const spec = entry.resource.spec;
                    const skill = Resource.skillSpecOf(spec) ?? null;
                    return {
                      entry,
                      skill,
                      served: skill === null ? entry.resource.id : (Resource.servedNameOf(skill) ?? entry.resource.id),
                    };
                  })
                  .toSorted((a, b) => a.served.localeCompare(b.served))
                  .map(({ entry, skill, served }) => {
                    const shadowed = shadowedBy(entry.resource.id);
                    return (
                      <li key={entry.resource.id} className="flex min-w-0 items-center gap-2 px-3 py-1 text-sm">
                        {group.sourceId !== null && skill !== null && skill.skillName !== null ? (
                          <Link
                            to="/skills/$sourceId/$skillName"
                            params={{ sourceId: group.sourceId, skillName: skill.skillName }}
                            className="shrink-0 font-mono text-[0.8125rem] hover:underline"
                          >
                            <SkillName name={served} />
                          </Link>
                        ) : (
                          <Link
                            to="/catalog/$resourceId"
                            params={{ resourceId: entry.resource.id }}
                            search={{}}
                            className="shrink-0 font-mono text-[0.8125rem] hover:underline"
                          >
                            <SkillName name={served} />
                          </Link>
                        )}
                        <span
                          className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                          title={entry.resource.description === "" ? undefined : entry.resource.description}
                        >
                          {entry.resource.description}
                        </span>
                        {shadowed === undefined ? null : (
                          <Badge
                            variant="destructive"
                            className="font-normal"
                            title="Another skill resource is served under the same name"
                          >
                            not served: name taken by {names.resourceName(shadowed)}
                          </Badge>
                        )}
                        <TagBadges
                          resource={entry.resource}
                          auto={false}
                          limit={3}
                          className="hidden shrink-0 flex-nowrap md:flex"
                        />
                        {shared === undefined ? <Why entry={entry} state="on" names={names} /> : null}
                        {control?.(entry, "on")}
                      </li>
                    );
                  })}
              </ul>
            </div>
          );
        })}
      </Card>
    </Section>
  );
}

/** What rules touched but left off: by kind, one line each; folded unless there are controls to turn them on. */
function Excluded({
  entries,
  names,
  control,
}: {
  readonly entries: ReadonlyArray<Selection.Entry>;
  readonly names: Names;
  readonly control: Control | undefined;
}) {
  if (entries.length === 0) {
    return null;
  }
  const kinds = Resource.ResourceKind.literals.filter((kind) => ofKind(entries, kind).length > 0);
  return (
    <Collapsible defaultOpen={control !== undefined}>
      <CollapsibleTrigger className="group/trigger flex cursor-pointer items-center gap-2 text-sm font-medium">
        <ChevronRight className="size-4 text-muted-foreground transition-transform group-data-[panel-open]/trigger:rotate-90" />
        Off{" "}
        <span className="font-normal text-muted-foreground">{entries.length}, touched by a rule but not served</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Card className="mt-2 gap-0 divide-y py-0">
          {kinds.map((kind) => (
            <div key={kind} className="py-1">
              <div className="px-3 pt-1 text-xs text-muted-foreground">{kindLabels[kind]}</div>
              {ofKind(entries, kind).map((entry) => (
                <Row
                  key={entry.resource.id}
                  entry={entry}
                  state="off"
                  names={names}
                  detail={entry.resource.id}
                  control={control}
                />
              ))}
            </div>
          ))}
        </Card>
      </CollapsibleContent>
    </Collapsible>
  );
}
