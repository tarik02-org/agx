import type * as Client from "@agx-hub/domain/Client";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as SelectionEngine from "../src/SelectionEngine.ts";

const epoch = DateTime.makeUnsafe(0);

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

const instructions = (id: string): Resource.Resource => ({
  id: rid(id),
  name: id,
  description: "",
  spec: Resource.ResourceSpec.cases.Instructions.make({ content: `# ${id}`, order: 500 }),
  ownerId: null,
  draft: false,
  labels: [],
  autoLabels: [],
  createdAt: epoch,
  updatedAt: epoch,
});

const R = (id: string) => Bundle.Item.cases.Resource.make({ resourceId: rid(id) });

// SAFETY: a test fixture.
const laptop = {
  id: "cli_l" as Client.ClientId,
  slug: "work-laptop" as Client.ClientSlug,
  name: "Work Laptop",
  signals: ["work"],
};

const me = Rule.Owner.cases.User.make({});
let seq = 0;
const rule = (
  when: Rule.Conditions,
  action: Rule.Action,
  targets: ReadonlyArray<Bundle.Item>,
  owner: Rule.Owner = me,
): SelectionEngine.StoredRule => {
  seq += 1;
  const [first = R("none"), ...rest] = targets;
  // SAFETY: test fixtures.
  const id = `rul_${seq}` as Rule.RuleId;
  return {
    id,
    seq,
    name: `Rule ${seq}`,
    description: "",
    enabled: true,
    priority: 0,
    kind: "manual",
    owner,
    contextId: null,
    when,
    ...Rule.listsOf({ [Rule.listOf[action]]: [first, ...rest] }),
    mode: "default",
    tighten: {},
    expiresAt: null,
    userId: null,
    createdAt: epoch,
  };
};

const resources = ["codex-notes", "work-notes", "both", "project", "a", "b"].map(instructions);

const select = (
  rules: ReadonlyArray<SelectionEngine.StoredRule>,
  signals: ReadonlyArray<string>,
  context: Selection.Context = Selection.Context.cases.None.make({}),
) =>
  SelectionEngine.resolve({
    resources,
    bundles: [],
    rules,
    teams: [],
    client: laptop,
    context,
    signals: SelectionEngine.contextSignals(laptop, null, signals),
  });

const on = (selection: Selection.Selection) => selection.selected.map((entry) => entry.resource.id);

describe("context signals", () => {
  it("derive the client's name and signals and the harness, each once and sorted", () => {
    expect(SelectionEngine.contextSignals(laptop, "codex", ["ci", "work"], ["project:foo"])).toEqual([
      "ci",
      "client:work-laptop",
      "harness:codex",
      "project:foo",
      "work",
    ]);
    expect(ContextSignal.ofClient({ slug: "ci", signals: ["client:other", "ci"] })).toEqual(["client:ci", "ci"]);
  });

  it("match a rule when every key group has one of its signals in the context", () => {
    const either = rule({ signals: ["harness:codex", "harness:opencode"] }, "add", [R("codex-notes")]);
    const both = rule({ signals: ["harness:codex", "harness:opencode", "work"] }, "add", [R("both")]);
    const unprefixed = rule({ signals: ["ci", "work"] }, "add", [R("work-notes")]);
    const rules = [either, both, unprefixed];

    expect(on(select(rules, ["harness:opencode"]))).toEqual(["both", "codex-notes", "work-notes"]);
    // Off the laptop there is no `work` signal: the group of signals without a key fails.
    const elsewhere = SelectionEngine.resolve({
      resources,
      bundles: [],
      rules,
      teams: [],
      client: null,
      context: Selection.Context.cases.None.make({}),
      signals: ["harness:codex"],
    });
    expect(on(elsewhere)).toEqual(["codex-notes"]);
    expect(on(select(rules, ["harness:claude-code"]))).toEqual(["work-notes"]);
  });

  it("count each key group as a condition, so a rule with more groups wins", () => {
    const off = rule({ signals: ["harness:codex", "harness:opencode"] }, "remove", [R("a")]);
    // Created first, yet it has two groups to the other's one.
    const back = rule({ signals: ["harness:codex", "work"] }, "add", [R("a")]);
    const add = rule({}, "add", [R("a")]);
    expect(Rule.conditionCount(off.when)).toBe(1);
    expect(Rule.conditionCount(back.when)).toBe(2);
    expect(Rule.conditionCount({ signals: ["work"], path: ["/w/**"], gitRemote: ["github.com/a/*"] })).toBe(3);
    const selection = select([back, off, add], ["harness:codex"]);
    expect(on(selection)).toEqual(["a"]);
    expect(selection.selected[0]?.steps.map((step) => [step.ruleId, step.outcome])).toEqual([
      [add.id, "included"],
      [off.id, "removed"],
      [back.id, "included"],
    ]);
  });

  it("explain which signals held each group, and apply a rule's targets in order", () => {
    const batch = rule({ signals: ["harness:codex", "harness:opencode", "client:work-laptop", "work"] }, "add", [
      R("b"),
      R("a"),
    ]);
    const selection = select([batch], ["harness:codex"]);
    const [a, b] = selection.selected;
    expect(a?.steps[0]?.matched).toEqual({ signals: ["harness:codex", "client:work-laptop", "work"] });
    expect(b?.steps[0]?.ruleId).toBe(batch.id);
    expect(a?.steps.map((step) => SelectionEngine.describeStep(step, selection))).toEqual([
      `"${batch.name}" (me when harness:codex, client:work-laptop, work): add -> included`,
    ]);
    expect(SelectionEngine.conditionsLabel(batch.when)).toBe(
      "harness:codex | harness:opencode, client:work-laptop, work",
    );
    expect(selection.signals).toEqual(["client:work-laptop", "harness:codex", "work"]);
  });

  it("combine signals with path conditions, all of which must hold", () => {
    const project = rule({ signals: ["project:foo"], path: ["/w/foo/**"] }, "add", [R("project")]);
    const inFoo = Selection.Context.cases.Path.make({ path: "/w/foo/src" });
    expect(on(select([project], ["project:foo"], inFoo))).toEqual(["project"]);
    expect(on(select([project], [], inFoo))).toEqual([]);
    expect(on(select([project], ["project:foo"]))).toEqual([]);
    expect(SelectionEngine.matchConditions(project.when, { context: inFoo, signals: ["project:foo", "x"] })).toEqual({
      signals: ["project:foo"],
      path: ["/w/foo/**"],
    });
  });
});
