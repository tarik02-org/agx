/**
 * A rule's targets as the dialog edits them: rows of a verb (the list: turn on, offer, turn off), a kind, and the
 * targets of that kind. The rule keeps three lists (`Rule.TargetLists`); rows are a view over them: loading groups
 * the lists' targets by verb and kind, saving flattens the rows back.
 */
import type * as Bundle from "@agx-hub/domain/Bundle";
import * as Rule from "@agx-hub/domain/Rule";
import type { TargetKind } from "#/components/items-field.tsx";

/** One row: what the rule does (`verb`, a list of it) to targets of one kind. */
export interface Row {
  readonly verb: Rule.List;
  readonly kind: TargetKind;
  readonly targets: ReadonlyArray<Bundle.Item>;
}

/** The kinds a row may pick, in the order rows of one verb are grouped; `missing` only holds what loads that way. */
export const rowKinds: ReadonlyArray<TargetKind> = [
  "skill",
  "mcp_server",
  "instructions",
  "prompt",
  "system_prompt",
  "bundle",
  "label",
  "missing",
];

/**
 * What a row of `kind` may do. System prompt edits are on or off: agx launchers apply them as a launch starts, so
 * there is nothing for a harness to ask for, and agx hub never makes them requestable.
 */
export const verbsFor = (kind: TargetKind): ReadonlyArray<Rule.List> =>
  kind === "system_prompt" ? Rule.lists.filter((verb) => verb !== "offer") : Rule.lists;

/** The row a new action starts as. */
export const newRow = (): Row => ({ verb: "on", kind: "skill", targets: [] });

/**
 * A rule's lists as rows, one per verb and kind that has targets, verbs in the order a rule applies them and kinds in
 * `rowKinds` order; one empty `newRow` when the rule has no target.
 */
export const rowsOf = (lists: Rule.TargetLists, kindOf: (item: Bundle.Item) => TargetKind): ReadonlyArray<Row> => {
  const rows = Rule.lists.flatMap((verb) =>
    rowKinds.flatMap((kind) => {
      const targets = lists[verb].filter((target) => kindOf(target) === kind);
      return targets.length === 0 ? [] : [{ verb, kind, targets }];
    }),
  );
  return rows.length === 0 ? [newRow()] : rows;
};

/** The rows as a rule's lists: each verb's targets in row order, each once; empty rows count for nothing. */
export const listsOfRows = (rows: ReadonlyArray<Row>): Rule.TargetLists => {
  const listed = (verb: Rule.List) => {
    const targets = rows.filter((row) => row.verb === verb).flatMap((row) => row.targets);
    return targets.filter((target, index) => targets.findIndex((other) => Rule.sameTarget(other, target)) === index);
  };
  return { on: listed("on"), offer: listed("offer"), off: listed("off") };
};

/** The first target of a row that another row with a different verb also has; a rule holds a target in one list. */
export const conflictIn = (rows: ReadonlyArray<Row>, index: number): Bundle.Item | undefined => {
  const row = rows[index];
  return row?.targets.find((target) =>
    rows.some(
      (other, at) =>
        at !== index && other.verb !== row.verb && other.targets.some((theirs) => Rule.sameTarget(theirs, target)),
    ),
  );
};
