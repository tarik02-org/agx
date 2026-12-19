import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import { describe, expect, it } from "@effect/vitest";
import type { TargetKind } from "../src/components/items-field.tsx";
import { conflictIn, listsOfRows, newRow, rowsOf, verbsFor } from "../src/components/rule-rows.ts";

const R = (id: string) => Bundle.Item.cases.Resource.make({ resourceId: Resource.ResourceId.make(id) });
const L = (label: string) => Bundle.Item.cases.Label.make({ label: Resource.Label.make(label) });

const kindOfResource = (id: string): TargetKind =>
  id === "github" ? "mcp_server" : id === "review" || id === "tdd" ? "skill" : "missing";
const kindOf = (item: Bundle.Item): TargetKind =>
  Bundle.Item.guards.Resource(item) ? kindOfResource(item.resourceId) : "label";

describe("a rule's action rows", () => {
  it("group a rule's lists by verb, then kind, and flatten back", () => {
    const lists = { on: [L("work"), R("github"), R("review")], offer: [], off: [R("tdd"), R("gone")] };
    const rows = rowsOf(lists, kindOf);
    expect(rows.map((row) => [row.verb, row.kind, row.targets.length])).toEqual([
      ["on", "skill", 1],
      ["on", "mcp_server", 1],
      ["on", "label", 1],
      ["off", "skill", 1],
      ["off", "missing", 1],
    ]);
    expect(listsOfRows(rows)).toEqual({
      on: [R("review"), R("github"), L("work")],
      offer: [],
      off: [R("tdd"), R("gone")],
    });
    expect(rowsOf({ on: [], offer: [], off: [] }, kindOf)).toEqual([newRow()]);
  });

  it("ignore empty rows, merge rows of one verb, and drop a target repeated under it", () => {
    const rows = [
      { verb: "on" as const, kind: "skill" as const, targets: [R("review")] },
      { verb: "off" as const, kind: "skill" as const, targets: [] },
      { verb: "on" as const, kind: "skill" as const, targets: [R("review"), R("tdd")] },
    ];
    expect(listsOfRows(rows)).toEqual({ on: [R("review"), R("tdd")], offer: [], off: [] });
    expect(rows.map((_, index) => conflictIn(rows, index))).toEqual([undefined, undefined, undefined]);
  });

  it("find a target that rows of different verbs share", () => {
    const rows = [
      { verb: "on" as const, kind: "skill" as const, targets: [R("review")] },
      { verb: "off" as const, kind: "skill" as const, targets: [R("tdd"), R("review")] },
    ];
    expect(conflictIn(rows, 0)).toEqual(R("review"));
    expect(conflictIn(rows, 1)).toEqual(R("review"));
  });
});

describe("rule row verbs", () => {
  it("turns system prompt edits on or off, never offers them", () => {
    expect(verbsFor("system_prompt")).toEqual(["on", "off"]);
  });

  it("offers every other kind", () => {
    expect(verbsFor("mcp_server")).toContain("offer");
    expect(verbsFor("instructions")).toContain("offer");
  });
});
