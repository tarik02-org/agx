import { describe, expect, it } from "@effect/vitest";

import * as Edit from "../src/Edit.ts";
import cases from "./cases.json" with { type: "json" };

interface Case {
  readonly name: string;
  readonly target?: Edit.Target;
  readonly text: string;
  readonly edits: ReadonlyArray<Edit.Edit>;
  readonly result: string;
  readonly misses: ReadonlyArray<{ readonly edit: string; readonly op: number; readonly skipped: boolean }>;
}

// The cases agx's internal/sysprompt passes too, so agx and agx hub patch alike.
// SAFETY: test/cases.json is written to the Case shape; a mismatch fails the assertions below.
const shared = cases as ReadonlyArray<Case>;

describe("Edit.apply", () => {
  for (const c of shared) {
    it(c.name, () => {
      const applied = Edit.apply(c.text, Edit.forTarget(c.edits, c.target ?? "base"));
      expect(applied.text).toBe(c.result);
      expect(applied.misses.map(({ edit, op, skipped }) => ({ edit, op, skipped }))).toEqual(c.misses);
    });
  }
});

describe("Edit.invalid", () => {
  it("names malformed operations", () => {
    expect(Edit.invalid({ op: "remove_section", heading: "Personality" })).toBeDefined();
    expect(Edit.invalid({ op: "replace", match: "", with: "x" })).toBeDefined();
    expect(Edit.invalid({ op: "insert_after", anchor: "", text: "x" })).toBeDefined();
    expect(Edit.invalid({ op: "remove_section", heading: "## Personality" })).toBeUndefined();
  });
});
