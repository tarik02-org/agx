/**
 * Why something is on, offered or off in a selection: the step that decided it, the rule behind it in a few words, the steps before it, and the issues found.
 */
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import * as Match from "effect/Match";
import { Lock } from "lucide-react";
import {
  ActionBadge,
  cascades,
  ConditionChips,
  conditionsText,
  ModeBadge,
  outcomeVariant,
  policyText,
} from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { skillLabel } from "#/components/skill-name.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "#/components/ui/popover.tsx";
import { cn } from "cn";

/** Where a resource ended up: served, on request, or off. */
export type State = "on" | "request" | "off";

const viaText = (via: ReadonlyArray<string>, names: Names) => via.map(names.bundleName).join(" → ");

/**
 * The step that put a resource where it ended up: the enforcing or last adding one if on, the last offering one if on
 * request, the last other if off.
 */
const decisiveStep = (entry: Selection.Entry, state: State): Selection.Step | undefined =>
  Match.value(state).pipe(
    Match.when(
      "on",
      () =>
        entry.steps.find((step) => step.outcome === "enforced") ??
        entry.steps.filter((step) => step.outcome === "included").at(-1),
    ),
    Match.when("request", () => entry.steps.filter((step) => step.outcome === "requestable").at(-1)),
    Match.when(
      "off",
      () =>
        entry.steps.filter((step) => step.outcome !== "included" && step.outcome !== "enforced").at(-1) ??
        entry.steps.at(-1),
    ),
    Match.exhaustive,
  );

/** Who a step's rule is by, its name, and context/conditions. */
const shortRule = (step: Selection.Step, names: Names): string => {
  if (step.ruleName !== "") {
    return step.contextName === null ? step.ruleName : `${step.ruleName} · ${step.contextName}`;
  }
  const owner = Rule.Owner.match(step.owner, {
    Org: () => "Org",
    Team: (team) => names.teamName(team.teamId),
    User: () => "You",
  });
  const conditions = conditionsText(step.matched);
  return [owner, ...(conditions === "" ? [] : [conditions.replaceAll(", ", " · ")])].join(" · ");
};

/** A few words for why a resource is on (or off): who decided it, and how the rule reached it. */
export const whyText = (entry: Selection.Entry, state: State, names: Names): string => {
  if (state === "on" && entry.granted.length > 0 && entry.granted.length === entry.connections.length) {
    return "granted for this session";
  }
  const step = decisiveStep(entry, state);
  if (step === undefined) {
    return state === "on" ? "selected" : state;
  }
  const how =
    step.label !== null
      ? `label ${step.label}`
      : step.via.length > 0
        ? `bundle ${names.bundleName(step.via.at(-1) ?? "")}`
        : "";
  const outcome = state === "on" ? "" : `${step.outcome} · `;
  return `${outcome}${shortRule(step, names)}${how === "" ? "" : ` · ${how}`}`;
};

export const issueKey = (issue: Selection.Issue): string =>
  Selection.Issue.match(issue, {
    MissingResource: (missing) => `${missing.ruleId}:resource:${missing.resourceId}:${missing.via.join("/")}`,
    MissingBundle: (missing) => `${missing.ruleId}:bundle:${missing.bundleId}:${missing.via.join("/")}`,
    MissingContext: (missing) => `${missing.ruleId}:context:${missing.contextId}`,
    BundleCycle: (cycle) => `${cycle.ruleId}:cycle:${cycle.path.join("/")}`,
    SkillNameConflict: (conflict) => `skill:${conflict.resourceId}:${conflict.servedName}`,
  });

export const issueText = (issue: Selection.Issue, names: Names): string =>
  Selection.Issue.match(issue, {
    MissingResource: (missing) =>
      `A rule names resource ${missing.resourceId}, which does not exist${
        missing.via.length === 0 ? "" : ` (via bundle ${viaText(missing.via, names)})`
      }.`,
    MissingBundle: (missing) =>
      `A rule names bundle ${missing.bundleId}, which does not exist${
        missing.via.length === 0 ? "" : ` (via bundle ${viaText(missing.via, names)})`
      }.`,
    MissingContext: (missing) => `A rule references context ${missing.contextId}, which does not exist.`,
    BundleCycle: (cycle) => `Bundles include themselves: ${viaText(cycle.path, names)}; the cycle is skipped.`,
    SkillNameConflict: (conflict) =>
      `Skill resources ${names.resourceName(conflict.keptBy)} and ${names.resourceName(conflict.resourceId)} serve different skills as ${skillLabel(conflict.servedName)}; ` +
      `only ${names.resourceName(conflict.keptBy)} is served. Give one another served name.`,
  });

/** The why of a resource as a badge; it opens every step that touched it. */
export function Why({
  entry,
  state,
  names,
}: {
  readonly entry: Selection.Entry;
  readonly state: State;
  readonly names: Names;
}) {
  const on = state === "on";
  const enforced = on && entry.steps.some((step) => step.outcome === "enforced");
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Badge
            render={<button type="button" />}
            variant={on ? (enforced ? "default" : "outline") : state === "request" ? "secondary" : "destructive"}
            className={cn("max-w-56 cursor-pointer font-normal", on && !enforced && "text-muted-foreground")}
          />
        }
        aria-label={`Why ${entry.resource.name} is ${state === "request" ? "on request" : state}`}
      >
        {enforced ? <Lock /> : null}
        <span className="truncate">{whyText(entry, state, names)}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="grid w-96 max-w-[calc(100vw-2rem)] gap-3">
        <Steps steps={entry.steps} names={names} />
        {entry.granted.length === 0 ? null : (
          <p className="text-sm">
            Granted on request for this session
            {entry.granted.some((connection) => connection !== Resource.defaultConnection)
              ? ` (${entry.granted.join(", ")})`
              : ""}
            .
          </p>
        )}
        <PolicyOrigin entry={entry} names={names} />
      </PopoverContent>
    </Popover>
  );
}

/** A server's tool policy as its calls get it, and where it came from: the server's own, then each rule tightening it. */
function PolicyOrigin({ entry, names }: { readonly entry: Selection.Entry; readonly names: Names }) {
  const spec = entry.resource.spec;
  if (entry.tightenings.length === 0 || !Resource.ResourceSpec.guards.McpServer(spec)) {
    return null;
  }
  return (
    <div className="grid gap-1.5 border-t pt-2 text-sm">
      <div className="font-medium">Tool policy</div>
      <ul className="grid gap-1 text-muted-foreground">
        <li>The server: {policyText(spec.policy)}</li>
        {entry.tightenings.map((tightening) => (
          <li key={tightening.ruleId} className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-foreground">{tightening.ruleName}</span>
            {tightening.contextName === null ? null : <Badge variant="outline">{tightening.contextName}</Badge>}
            <span>({names.ownerLabel(tightening.owner)})</span>
            {Rule.conditionCount(tightening.matched) === 0 ? null : <ConditionChips when={tightening.matched} />}
            <span>tightens: {policyText(tightening.policy)}</span>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        A tool call gets the strictest of these; in each, the tool&apos;s own name wins over patterns, then the longest
        pattern. A rule never loosens the server&apos;s policy.
      </p>
    </div>
  );
}

function Steps({ steps, names }: { readonly steps: ReadonlyArray<Selection.Step>; readonly names: Names }) {
  return (
    <ol className="grid gap-1.5 text-sm">
      {steps.map((step, index) => (
        // A rule may reach a resource more than once, through different bundles
        <li key={`${step.ruleId}:${index}`} className="grid gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium">{step.ruleName}</span>
            {step.contextName === null ? null : <Badge variant="outline">{step.contextName}</Badge>}
            <span className="text-xs text-muted-foreground">{names.ownerLabel(step.owner)}</span>
            {Rule.conditionCount(step.matched) === 0 ? null : <ConditionChips when={step.matched} />}
            <ActionBadge action={step.action} />
            {step.action === "add" && cascades(step.owner) ? <ModeBadge mode={step.mode} /> : null}
            <span className="text-muted-foreground">→</span>
            <Badge variant={outcomeVariant(step.outcome)}>{step.outcome}</Badge>
            {step.via.length === 0 ? null : (
              <span className="text-muted-foreground">via bundle {viaText(step.via, names)}</span>
            )}
            {step.label === null ? null : (
              <span className="text-muted-foreground">
                via label <span className="font-mono text-foreground">{step.label}</span>
              </span>
            )}
          </div>
          {step.ruleDescription === "" ? null : <p className="text-xs text-muted-foreground">{step.ruleDescription}</p>}
        </li>
      ))}
    </ol>
  );
}
