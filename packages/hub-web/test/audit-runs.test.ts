import type { ToolCall } from "@agx-hub/domain";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { formatMillis, Row, rowsOf, summaryOf } from "../src/lib/audit-runs.ts";

const minute = 60_000;
const start = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-03-02T09:00:00Z"));

/** A call `at` minutes after 09:00 UTC, from client-x on acme-laptop to `server` unless told otherwise. */
const call = (
  id: string,
  at: number,
  overrides: Partial<{
    readonly user: string;
    readonly session: string | null;
    readonly server: string | null;
    readonly tool: string;
    readonly outcome: ToolCall.Outcome;
    readonly durationMs: number;
  }> = {},
): ToolCall.AuditEntry => ({
  id,
  user: { id: overrides.user ?? "jo", name: "Jo", email: "jo@example.com" },
  client: { id: "cli_1", name: "acme-laptop" },
  agent: { harness: "codex", name: "client-x", version: null, session: overrides.session ?? "s-1" },
  resourceId: overrides.server === undefined ? "tracker" : overrides.server,
  tool: overrides.tool ?? "search",
  outcome: overrides.outcome ?? "ok",
  durationMs: overrides.durationMs ?? 100,
  createdAt: DateTime.makeUnsafe(start + at * minute),
  cursor: `${id}.${id}`,
});

const byUtcDay = (entry: ToolCall.AuditEntry) => DateTime.formatIsoDateUtc(entry.createdAt);
/** The rows as the page lists them: a day's heading, a call's ID, a run's IDs. */
const listed = (rows: ReturnType<typeof rowsOf>) =>
  rows.map(
    Row.$match({
      Day: ({ day }) => day,
      Call: ({ entry }) => entry.id,
      Run: ({ entries }) => entries.map((entry) => entry.id),
    }),
  );

describe("rowsOf", () => {
  it("folds consecutive calls from the same source into one run and keeps a lone call a row", () => {
    const rows = rowsOf(
      [
        call("5", 40, { server: "wiki" }),
        call("4", 12),
        call("3", 11),
        call("2", 10),
        call("1", 9, { session: "s-2" }),
      ],
      byUtcDay,
    );
    expect(listed(rows)).toEqual(["2026-03-02", "5", ["4", "3", "2"], "1"]);
    expect(rows[2]?.key).toBe("run-4");
  });

  it("breaks a run at another source in between, a long gap, and a new day", () => {
    const rows = rowsOf(
      [
        // 00:02 and 23:57 UTC, either side of midnight
        call("6", 15 * 60 + 2),
        call("5", 15 * 60 - 3),
        call("4", 30),
        call("3", 29, { user: "sam" }),
        call("2", 28),
        call("1", 28 - 11),
      ],
      byUtcDay,
    );
    expect(listed(rows)).toEqual(["2026-03-03", "6", "2026-03-02", "5", "4", "3", "2", "1"]);
  });
});

describe("summaryOf", () => {
  it("spans the run, counts tools most called first and outcomes in their order, and totals durations", () => {
    const summary = summaryOf([
      call("4", 13, { tool: "read", outcome: "error", durationMs: 400 }),
      call("3", 12, { tool: "search", durationMs: 10 }),
      call("2", 11, { tool: "read", durationMs: 30 }),
      call("1", 10, { tool: "read", outcome: "blocked", durationMs: 20 }),
    ]);
    expect(DateTime.toEpochMillis(summary.from)).toBe(start + 10 * minute);
    expect(DateTime.toEpochMillis(summary.to)).toBe(start + 13 * minute);
    expect(summary.tools).toEqual([
      { tool: "read", count: 3 },
      { tool: "search", count: 1 },
    ]);
    expect(summary.outcomes).toEqual([
      { outcome: "ok", count: 2 },
      { outcome: "error", count: 1 },
      { outcome: "blocked", count: 1 },
    ]);
    expect(summary.totalMillis).toBe(460);
    expect(summary.medianMillis).toBe(25);
  });

  it("takes the middle duration of an odd count", () => {
    expect(
      summaryOf([call("3", 3, { durationMs: 900 }), call("2", 2, { durationMs: 5 }), call("1", 1)]).medianMillis,
    ).toBe(100);
  });
});

describe("formatMillis", () => {
  it("fits a duration to a narrow column", () => {
    expect(formatMillis(840)).toBe("840 ms");
    expect(formatMillis(2400)).toBe("2.4 s");
    expect(formatMillis(14_200)).toBe("14 s");
    expect(formatMillis(185_000)).toBe("3 min 5 s");
    expect(formatMillis(120_000)).toBe("2 min");
  });
});
