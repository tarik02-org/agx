/**
 * The audit log as the Tool calls page lays it out: a heading per day, and runs of calls from the same source (same
 * user, machine, agent and session, to the same server) made one after the other, which fold into one row.
 */
import { ToolCall } from "@agx-hub/domain";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";

/** Calls further apart than this are never one run, even from the same source with nothing between them. */
export const runGapMillis = 10 * 60 * 1000;

/** A heading, a lone call, or a run of calls (newest first, as the log lists them; two or more). */
export type Row = Data.TaggedEnum<{
  Day: { readonly key: string; readonly day: string };
  Call: { readonly key: string; readonly entry: ToolCall.AuditEntry };
  Run: { readonly key: string; readonly entries: ReadonlyArray<ToolCall.AuditEntry> };
}>;
export const Row = Data.taggedEnum<Row>();

const sameSource = (a: ToolCall.AuditEntry, b: ToolCall.AuditEntry): boolean =>
  a.user.id === b.user.id &&
  a.machine?.id === b.machine?.id &&
  a.agent.harness === b.agent.harness &&
  a.agent.name === b.agent.name &&
  a.agent.session === b.agent.session &&
  a.resourceId === b.resourceId;

const millisBetween = (newer: ToolCall.AuditEntry, older: ToolCall.AuditEntry): number =>
  DateTime.toEpochMillis(newer.createdAt) - DateTime.toEpochMillis(older.createdAt);

/**
 * The rows of entries listed newest first: a `Day` heading wherever `dayOf` changes, then each run of two or more
 * consecutive calls from the same source, at most `runGapMillis` apart, as one `Run`, and every other call as a `Call`.
 * A run's key is its newest call's ID, so it stays the same as older pages load.
 */
export const rowsOf = (
  entries: ReadonlyArray<ToolCall.AuditEntry>,
  dayOf: (entry: ToolCall.AuditEntry) => string,
): ReadonlyArray<Row> => {
  const rows: Array<Row> = [];
  let day: string | undefined;
  let run: Array<ToolCall.AuditEntry> = [];
  const flush = () => {
    const [first] = run;
    if (first !== undefined) {
      rows.push(
        run.length === 1
          ? Row.Call({ key: first.id, entry: first })
          : Row.Run({ key: `run-${first.id}`, entries: run }),
      );
    }
    run = [];
  };
  for (const entry of entries) {
    const entryDay = dayOf(entry);
    if (entryDay !== day) {
      flush();
      day = entryDay;
      rows.push(Row.Day({ key: `day-${entryDay}`, day: entryDay }));
    }
    const last = run.at(-1);
    if (last !== undefined && !(sameSource(last, entry) && millisBetween(last, entry) <= runGapMillis)) {
      flush();
    }
    run.push(entry);
  }
  flush();
  return rows;
};

export interface RunSummary {
  readonly from: DateTime.Utc;
  readonly to: DateTime.Utc;
  /** The tools called, each once, most called first (ties: called last first). */
  readonly tools: ReadonlyArray<{ readonly tool: string; readonly count: number }>;
  /** How many calls ended each way, in the order `ToolCall.Outcome` lists outcomes; only those that occurred. */
  readonly outcomes: ReadonlyArray<{ readonly outcome: ToolCall.Outcome; readonly count: number }>;
  readonly totalMillis: number;
  readonly medianMillis: number;
}

/** What a run's row shows of its calls (listed newest first). */
export const summaryOf = (entries: ReadonlyArray<ToolCall.AuditEntry>): RunSummary => {
  const tools = new Map<string, number>();
  const outcomes = new Map<ToolCall.Outcome, number>();
  for (const entry of entries) {
    tools.set(entry.tool, (tools.get(entry.tool) ?? 0) + 1);
    outcomes.set(entry.outcome, (outcomes.get(entry.outcome) ?? 0) + 1);
  }
  const durations = entries.map((entry) => entry.durationMs).toSorted((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  const median =
    durations.length % 2 === 1
      ? (durations[middle] ?? 0)
      : Math.round(((durations[middle - 1] ?? 0) + (durations[middle] ?? 0)) / 2);
  const newest = entries[0];
  const oldest = entries.at(-1);
  return {
    from: oldest?.createdAt ?? DateTime.makeUnsafe(0),
    to: newest?.createdAt ?? DateTime.makeUnsafe(0),
    // `Array.sort` is stable, so equal counts keep the order the calls are listed in, newest first.
    tools: [...tools].map(([tool, count]) => ({ tool, count })).toSorted((a, b) => b.count - a.count),
    outcomes: ToolCall.Outcome.literals.flatMap((outcome) => {
      const count = outcomes.get(outcome);
      return count === undefined ? [] : [{ outcome, count }];
    }),
    totalMillis: durations.reduce((sum, duration) => sum + duration, 0),
    medianMillis: median,
  };
};

/** A duration in words fit for a narrow column: `840 ms`, `2.4 s`, `14 s`, `3 min 5 s`. */
export const formatMillis = (millis: number): string => {
  if (millis < 1000) {
    return `${millis} ms`;
  }
  if (millis < 60_000) {
    const seconds = millis / 1000;
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  }
  const seconds = Math.round(millis / 1000);
  const rest = seconds % 60;
  return `${Math.floor(seconds / 60)} min${rest === 0 ? "" : ` ${rest} s`}`;
};
