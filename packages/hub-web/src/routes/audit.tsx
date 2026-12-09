import * as Audit from "@agx-hub/domain/Audit";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import {
  ChartNoAxesColumn,
  Check,
  ChevronRight,
  CircleSlash,
  Clock,
  Hand,
  Hourglass,
  ShieldBan,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import type { Choice } from "#/components/choice.tsx";
import { useManages } from "#/components/config.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { MultiFilter } from "#/components/multi-filter.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "#/components/ui/table.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "#/components/ui/tooltip.tsx";
import { formatMillis, Row, rowsOf, summaryOf } from "#/lib/audit-runs.ts";
import { cn } from "#/lib/utils.ts";

const isOutcome = Schema.is(Audit.Outcome);

const values = Schema.optional(Schema.Array(Schema.String));

/** The filters, each any of several values (`Audit.Filter`). */
const AuditSearch = Schema.Struct({
  user: values,
  client: values,
  harness: values,
  server: values,
  tool: values,
  outcome: Schema.optional(Schema.Array(Audit.Outcome)),
});
type AuditSearch = typeof AuditSearch.Type;
type FilterKey = keyof AuditSearch;

export const Route = createFileRoute("/audit")({
  head: () => ({ meta: [{ title: pageTitle("Tool calls") }] }),
  validateSearch: Schema.toStandardSchemaV1(AuditSearch),
  component: AuditLog,
});

const isChosen = <A,>(chosen: ReadonlyArray<A> | undefined): chosen is ReadonlyArray<A> =>
  chosen !== undefined && chosen.length > 0;

/** The filter the search parameters ask for; one without values filters nothing, so it is left out. */
const filterOf = (search: AuditSearch): Audit.Filter => {
  const filter: Types.Mutable<Audit.Filter> = {};
  if (isChosen(search.user)) {
    filter.user = search.user;
  }
  if (isChosen(search.client)) {
    filter.client = search.client;
  }
  if (isChosen(search.harness)) {
    filter.harness = search.harness;
  }
  if (isChosen(search.server)) {
    filter.server = search.server;
  }
  if (isChosen(search.tool)) {
    filter.tool = search.tool;
  }
  if (isChosen(search.outcome)) {
    filter.outcome = search.outcome;
  }
  return filter;
};

/** How an outcome shows as a pill: an icon, and a tone shared by single calls and runs. */
const outcomeLook: Readonly<Record<Audit.Outcome, { readonly icon: LucideIcon; readonly tone: string }>> = {
  ok: { icon: Check, tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
  error: { icon: X, tone: "bg-red-500/10 text-red-700 dark:text-red-400" },
  failed: { icon: TriangleAlert, tone: "bg-red-500/10 text-red-700 dark:text-red-400" },
  timed_out: { icon: Clock, tone: "bg-amber-500/10 text-amber-700 dark:text-amber-400" },
  blocked: { icon: ShieldBan, tone: "bg-rose-500/10 text-rose-700 dark:text-rose-400" },
  denied: { icon: Hand, tone: "bg-rose-500/10 text-rose-700 dark:text-rose-400" },
  approval_required: { icon: Hourglass, tone: "bg-sky-500/10 text-sky-700 dark:text-sky-400" },
  cancelled: { icon: CircleSlash, tone: "bg-muted text-muted-foreground" },
};

const outcomeLabel: Readonly<Record<Audit.Outcome, string>> = {
  ok: "ok",
  error: "tool error",
  failed: "failed",
  cancelled: "cancelled",
  timed_out: "timed out",
  blocked: "blocked",
  approval_required: "awaiting approval",
  denied: "declined",
};

const dayOf = (entry: Audit.Entry) =>
  DateTime.formatLocal(entry.createdAt, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
const minuteOf = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const secondsOf = (at: DateTime.Utc) => DateTime.formatLocal(at, { second: "2-digit" }).padStart(2, "0");
const fullTimeOf = (at: DateTime.Utc) => DateTime.formatLocal(at, { dateStyle: "medium", timeStyle: "medium" });

/** The agent, as the identity column names it: its harness definition, else its own name, else its harness; muted, its version. */
function AgentName({ agent }: { readonly agent: Audit.Agent }) {
  const name = agent.harnessDefinition ?? agent.name ?? agent.harness;
  if (name === null) {
    return <span className="text-muted-foreground italic">unknown agent</span>;
  }
  const title = [
    agent.harness === null ? null : `Harness: ${agent.harness}`,
    agent.harnessDefinition === null ? null : `Definition: ${agent.harnessDefinition}`,
    agent.name === null || agent.name === agent.harness ? null : `Agent: ${agent.name}`,
    agent.version === null ? null : `Version: ${agent.version}`,
  ]
    .filter((line) => line !== null)
    .join("\n");
  return (
    <span title={title}>
      {name}
      {agent.version === null ? null : <span className="text-muted-foreground"> {agent.version}</span>}
    </span>
  );
}

/**
 * Where a call came from: the client and the agent on it on one line, and under it the launch it belongs to, when its
 * launcher named one (cut off, the whole ID in its tooltip).
 */
function Source({ entry }: { readonly entry: Audit.Entry }) {
  const { launch } = entry.agent;
  return (
    <div className="grid min-w-0 leading-tight">
      <span className="truncate">
        {entry.client?.name ?? "web app"}
        <span className="text-muted-foreground"> · </span>
        <AgentName agent={entry.agent} />
      </span>
      {launch === null ? null : (
        <span className="truncate font-mono text-[11px] text-muted-foreground" title={launch}>
          {launch}
        </span>
      )}
    </div>
  );
}

const serverOf = (entry: Audit.Entry) => entry.resourceId ?? "agx hub";

const cell = "px-2 py-1";

function AuditLog() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const manages = useManages();
  const filter = filterOf(search);
  const filtering = Object.keys(filter).length > 0;
  const log = useInfiniteQuery(Api.auditLog(filter));
  const facets = useQuery(Api.auditFacets);
  const resources = useQuery(Api.resources);
  // Which runs are unfolded: a passing view of the rows on screen, not worth a URL.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });
  const setFilter = (key: FilterKey) => (chosen: ReadonlyArray<string>) =>
    void navigate({
      search: (prev) => ({ ...prev, [key]: chosen.length === 0 ? undefined : chosen }),
      replace: true,
    });
  const clearFilters = () => void navigate({ search: {}, replace: true });

  const serverName = (server: string) =>
    server === Audit.hubServer
      ? "agx hub"
      : (resources.data?.find((resource) => resource.id === server)?.name ?? server);
  const servers: ReadonlyArray<Choice> = (facets.data?.servers ?? []).map((server) => ({
    value: server,
    label: serverName(server),
    detail: server === Audit.hubServer || serverName(server) === server ? undefined : server,
  }));
  // Tools of the chosen servers only, when servers are chosen.
  const toolsOn = (facets.data?.tools ?? []).filter(
    (tool) => filter.server === undefined || filter.server.includes(tool.server),
  );
  const tools: ReadonlyArray<Choice> = [...new Set(toolsOn.map((tool) => tool.tool))].toSorted().map((tool) => ({
    value: tool,
    label: tool,
    detail: toolsOn
      .filter((candidate) => candidate.tool === tool)
      .map((candidate) => serverName(candidate.server))
      .join(", "),
  }));

  const entries = log.data?.pages.flat() ?? [];
  const rows = rowsOf(entries, dayOf);
  const columns = manages ? 6 : 5;

  return (
    <>
      <PageHeader
        title="Tool calls"
        description={
          manages
            ? "Calls of upstream tools in your organization: who made them, from which client and agent, and how they ended. Arguments are not kept."
            : "Your calls of upstream tools: from which client and agent, and how they ended. Arguments are not kept."
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {manages ? (
          <MultiFilter
            label="User"
            options={(facets.data?.users ?? []).map((user) => ({
              value: user.id,
              label: user.name,
              detail: user.email,
            }))}
            value={search.user ?? []}
            onChange={setFilter("user")}
          />
        ) : null}
        <MultiFilter
          label="Client"
          options={(facets.data?.clients ?? []).map((client) => ({ value: client.id, label: client.name }))}
          value={search.client ?? []}
          onChange={setFilter("client")}
        />
        <MultiFilter
          label="Agent"
          searchPlaceholder="Find an agent…"
          options={(facets.data?.harnesses ?? []).map((agent) => ({
            value: agent.name,
            label: agent.name,
            detail: agent.harness === null || agent.harness === agent.name ? undefined : agent.harness,
          }))}
          value={search.harness ?? []}
          onChange={setFilter("harness")}
        />
        <MultiFilter label="Server" options={servers} value={search.server ?? []} onChange={setFilter("server")} />
        <MultiFilter label="Tool" options={tools} value={search.tool ?? []} onChange={setFilter("tool")} />
        <MultiFilter
          label="Outcome"
          searchPlaceholder="Find an outcome…"
          options={(facets.data?.outcomes ?? []).map((outcome) => ({ value: outcome, label: outcomeLabel[outcome] }))}
          value={search.outcome ?? []}
          onChange={(chosen) => setFilter("outcome")(chosen.filter(isOutcome))}
        />
        {filtering ? (
          <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={clearFilters}>
            <X />
            Clear filters
          </Button>
        ) : null}
      </div>
      <LoadAlert query={log} what="the tool calls" className="mb-4" />
      {log.isPending ? <ListSkeleton /> : null}
      {log.data !== undefined && entries.length === 0 ? (
        filtering ? (
          <EmptyState icon={Wrench} title="No calls match" description="No tool call passes these filters.">
            <Button variant="outline" onClick={clearFilters}>
              Clear filters
            </Button>
          </EmptyState>
        ) : (
          <EmptyState
            icon={Wrench}
            title="No tool calls yet"
            description="Calls of upstream tools show up here once a harness makes them."
          />
        )
      ) : null}
      {entries.length === 0 ? null : (
        <Card className="gap-0 py-0">
          <Table className="table-fixed text-[13px]">
            <colgroup>
              <col className="w-34" />
              {manages ? <col className="w-24" /> : null}
              <col className="w-52" />
              <col />
              <col className="w-32" />
              <col className="w-34" />
            </colgroup>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-8 pr-2 pl-3 text-xs">When</TableHead>
                {manages ? <TableHead className="h-8 px-2 text-xs">Who</TableHead> : null}
                <TableHead className="h-8 px-2 text-xs">Client and agent</TableHead>
                <TableHead className="h-8 px-2 text-xs">Call</TableHead>
                <TableHead className="h-8 px-2 text-xs">Outcome</TableHead>
                <TableHead className="h-8 pr-3 pl-2 text-right text-xs">Duration</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(
                Row.$match({
                  Day: ({ key, day }) => <DayRow key={key} day={day} columns={columns} />,
                  Call: ({ key, entry }) => <CallRow key={key} entry={entry} manages={manages} />,
                  Run: ({ key, entries }) => (
                    <RunRows
                      key={key}
                      entries={entries}
                      manages={manages}
                      unfolded={open.has(key)}
                      onToggle={() => toggle(key)}
                    />
                  ),
                }),
              )}
            </TableBody>
          </Table>
        </Card>
      )}
      {log.hasNextPage ? (
        <div className="mt-3 flex justify-center">
          <Button
            variant="outline"
            size="sm"
            disabled={log.isFetchingNextPage}
            onClick={() => void log.fetchNextPage()}
          >
            {log.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function DayRow({ day, columns }: { readonly day: string; readonly columns: number }) {
  return (
    <TableRow className="bg-muted/40 hover:bg-muted/40">
      <TableCell colSpan={columns} className="px-3 py-1 text-xs font-medium text-muted-foreground">
        {day}
      </TableCell>
    </TableRow>
  );
}

/** `children` with `tip` in a tooltip. */
function Tip({
  tip,
  className,
  children,
}: {
  readonly tip: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span />} className={className}>
        {children}
      </TooltipTrigger>
      <TooltipContent className="max-w-sm whitespace-pre-line">{tip}</TooltipContent>
    </Tooltip>
  );
}

/** How a call ended, or how many calls of a run ended so: an icon, the label or the count, named in the tooltip. */
function OutcomePill({ outcome, count }: { readonly outcome: Audit.Outcome; readonly count?: number }) {
  const { icon: Icon, tone } = outcomeLook[outcome];
  return (
    <Tip
      tip={count === undefined ? outcomeLabel[outcome] : `${count} ${outcomeLabel[outcome]}`}
      className={cn(
        "inline-flex h-5 items-center gap-1 rounded-full px-1.5 text-[11px] font-medium tabular-nums",
        tone,
      )}
    >
      <Icon className="size-3" aria-hidden />
      {count ?? outcomeLabel[outcome]}
    </Tip>
  );
}

/** A call's time: hours and minutes, the seconds muted, the whole date and time in its tooltip. */
function CallTime({ at }: { readonly at: DateTime.Utc }) {
  return (
    <Tip tip={fullTimeOf(at)} className="text-xs tabular-nums">
      {minuteOf(at)}
      <span className="text-muted-foreground">:{secondsOf(at)}</span>
    </Tip>
  );
}

/** A duration: the total, and for a run its median beside it, muted. */
function Duration({ total, median }: { readonly total: number; readonly median?: number }) {
  return (
    <span className="inline-flex items-center justify-end gap-2 tabular-nums">
      {median === undefined ? null : (
        <Tip tip="median" className="inline-flex items-center gap-0.5 text-xs text-muted-foreground">
          <ChartNoAxesColumn className="size-3" aria-hidden />
          {formatMillis(median)}
        </Tip>
      )}
      <span>{formatMillis(total)}</span>
    </span>
  );
}

/** Indents a single call's time past a run's chevron, so the times line up. */
const timeCell = cn(cell, "pl-10");

function CallRow({ entry, manages }: { readonly entry: Audit.Entry; readonly manages: boolean }) {
  return (
    <TableRow>
      <TableCell className={timeCell}>
        <CallTime at={entry.createdAt} />
      </TableCell>
      {manages ? (
        <TableCell className={cn(cell, "truncate")}>
          <span title={entry.user.email}>{entry.user.name}</span>
        </TableCell>
      ) : null}
      <TableCell className={cell}>
        <Source entry={entry} />
      </TableCell>
      <TableCell className={cn(cell, "truncate font-mono text-xs")}>
        <span className="text-muted-foreground">{serverOf(entry)} / </span>
        {entry.tool}
      </TableCell>
      <TableCell className={cell}>
        <OutcomePill outcome={entry.outcome} />
      </TableCell>
      <TableCell className={cn(cell, "pr-3 text-right")}>
        <Duration total={entry.durationMs} />
      </TableCell>
    </TableRow>
  );
}

/** A tool of a run, with how many times it was called when more than once. */
const toolLabel = ({ tool, count }: { readonly tool: string; readonly count: number }) =>
  count === 1 ? tool : `${tool} ×${count}`;

const chip = "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 font-mono text-[11px]";

/** The room the `+N` chip takes beside the chips shown, in pixels, with the gap before it. */
const moreChipWidth = 36;

/**
 * A run's tools as chips on one line: as many whole chips as fit the cell, then a `+N` chip with the rest in its
 * tooltip. Every chip is laid out once, out of sight, to know its width; the cell's width is watched, so resizing the
 * window shows more or fewer.
 */
function ToolChips({ tools }: { readonly tools: ReadonlyArray<{ readonly tool: string; readonly count: number }> }) {
  const box = useRef<HTMLSpanElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const [fitting, setFitting] = useState(tools.length);
  useLayoutEffect(() => {
    const outer = box.current;
    const measured = ruler.current;
    if (outer === null || measured === null) {
      return;
    }
    const measure = () => {
      const widths = Array.from(measured.children, (child) => child.getBoundingClientRect().width);
      const room = outer.getBoundingClientRect().width;
      const gap = 4;
      const fits = (count: number, reserve: number) =>
        widths.slice(0, count).reduce((sum, width) => sum + width + gap, 0) - gap + reserve <= room;
      if (fits(widths.length, 0)) {
        setFitting(widths.length);
        return;
      }
      let count = widths.length - 1;
      while (count > 0 && !fits(count, moreChipWidth)) {
        count -= 1;
      }
      // One chip always shows, cut off if it must: a run of one long tool name still names it.
      setFitting(Math.max(count, 1));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    return () => observer.disconnect();
  }, [tools]);
  const rest = tools.slice(fitting);
  const chipOf = (tool: { readonly tool: string; readonly count: number }) => (
    <span key={tool.tool} className={cn(chip, "min-w-0")}>
      <span className="truncate">{tool.tool}</span>
      {tool.count === 1 ? null : <span className="shrink-0 text-muted-foreground">×{tool.count}</span>}
    </span>
  );
  return (
    <span ref={box} className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
      <span ref={ruler} aria-hidden className="invisible absolute flex gap-1 whitespace-nowrap">
        {tools.map(chipOf)}
      </span>
      {tools.slice(0, fitting).map(chipOf)}
      {rest.length === 0 ? null : (
        <Tip tip={rest.map(toolLabel).join("\n")} className={cn(chip, "shrink-0 text-muted-foreground")}>
          +{rest.length}
        </Tip>
      )}
    </span>
  );
}

/** A run of calls from one source: one row summing them up, and when unfolded a row per call under it. */
function RunRows({
  entries,
  manages,
  unfolded,
  onToggle,
}: {
  readonly entries: ReadonlyArray<Audit.Entry>;
  readonly manages: boolean;
  readonly unfolded: boolean;
  readonly onToggle: () => void;
}) {
  const [first] = entries;
  if (first === undefined) {
    return null;
  }
  const summary = summaryOf(entries);
  return (
    <>
      <TableRow className="cursor-pointer" onClick={onToggle}>
        <TableCell className={cn(cell, "pl-3")}>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              className="-ml-1"
              aria-expanded={unfolded}
              aria-label={unfolded ? "Fold these calls" : "Show each of these calls"}
              onClick={(event) => {
                event.stopPropagation();
                onToggle();
              }}
            >
              <ChevronRight className={cn("transition-transform", unfolded && "rotate-90")} />
            </Button>
            <Tip
              tip={`${fullTimeOf(summary.from)} to\n${fullTimeOf(summary.to)}`}
              className="text-xs whitespace-nowrap tabular-nums"
            >
              {minuteOf(summary.from)}–{minuteOf(summary.to)}
            </Tip>
            <Tip
              tip={`${entries.length} calls`}
              className="ml-0.5 inline-flex h-4 min-w-5 shrink-0 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium text-muted-foreground tabular-nums"
            >
              {entries.length}
            </Tip>
          </div>
        </TableCell>
        {manages ? (
          <TableCell className={cn(cell, "truncate")}>
            <span title={first.user.email}>{first.user.name}</span>
          </TableCell>
        ) : null}
        <TableCell className={cell}>
          <Source entry={first} />
        </TableCell>
        <TableCell className={cell}>
          <div className="flex min-w-0 items-center gap-1">
            <span className="shrink-0 font-mono text-xs text-muted-foreground">{serverOf(first)} /</span>
            <ToolChips tools={summary.tools} />
          </div>
        </TableCell>
        <TableCell className={cell}>
          <div className="flex flex-nowrap items-center gap-1">
            {summary.outcomes.map(({ outcome, count }) => (
              <OutcomePill key={outcome} outcome={outcome} count={count} />
            ))}
          </div>
        </TableCell>
        <TableCell className={cn(cell, "pr-3 text-right")}>
          <Duration total={summary.totalMillis} median={summary.medianMillis} />
        </TableCell>
      </TableRow>
      {unfolded
        ? entries.map((entry) => (
            <TableRow key={entry.id} className="bg-muted/20">
              <TableCell className={timeCell}>
                <CallTime at={entry.createdAt} />
              </TableCell>
              {manages ? <TableCell className={cell} /> : null}
              <TableCell className={cell} />
              <TableCell className={cn(cell, "truncate font-mono text-xs")}>{entry.tool}</TableCell>
              <TableCell className={cell}>
                <OutcomePill outcome={entry.outcome} />
              </TableCell>
              <TableCell className={cn(cell, "pr-3 text-right")}>
                <Duration total={entry.durationMs} />
              </TableCell>
            </TableRow>
          ))
        : null}
    </>
  );
}
