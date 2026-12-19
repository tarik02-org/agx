import type { SessionRequest } from "@opencode/plugin/effect/session";
import * as Edit from "agx-system-prompt/Edit";

import type { SystemPromptEdit } from "./schema.ts";

type SystemPart = SessionRequest["system"][number];

/** Marks the parts agx's base edits added or changed, so a request they were applied to is not edited twice. */
export const editedKey = "agx.systemPrompt";

/** An edit with the index each operation of its patch had as the daemon described it. */
export interface PluginEdit extends Edit.Edit {
  readonly opIndices?: ReadonlyArray<number> | undefined;
}

const known = (op: SystemPromptEdit["patch"][number]): boolean =>
  ["remove_section", "replace", "insert_before", "insert_after"].includes(op.op);

/**
 * An edit as the daemon describes it, as `agx-system-prompt` applies it. Operations this plugin does not know are left
 * out; misses keep naming operations by their place in the daemon's patch.
 */
export const toEdit = (edit: SystemPromptEdit): PluginEdit => ({
  id: edit.id,
  target: edit.target,
  mode: edit.mode,
  text: edit.text,
  order: edit.order,
  on_miss: edit.onMiss === "skip" ? "skip" : "warn",
  opIndices: edit.patch.flatMap((op, index) => (known(op) ? [index] : [])),
  patch: edit.patch.flatMap((op): ReadonlyArray<Edit.Op> => {
    switch (op.op) {
      case "remove_section":
        return [{ op: "remove_section", heading: op.heading }];
      case "replace":
        return [{ op: "replace", match: op.match, with: op.with, all: op.all }];
      case "insert_before":
      case "insert_after":
        return [{ op: op.op, anchor: op.anchor, text: op.text }];
      default:
        return [];
    }
  }),
});

const marked = (text: string): SystemPart => ({
  type: "text",
  text,
  metadata: { [editedKey]: true },
});

/**
 * Applies the base edits among `edits` to the system parts OpenCode built, leaving out the parts `skip` names (agx's
 * instructions): an append adds a part after them, a prepend one before them, a replace puts one part in their place,
 * and a patch edits the text of each. A patch operation misses only when it finds nothing in any part. Returns the
 * misses; a request whose parts were edited already is left alone.
 */
export const applyBase = (
  system: Array<SystemPart>,
  edits: ReadonlyArray<PluginEdit>,
  skip: (part: SystemPart) => boolean,
): ReadonlyArray<Edit.Miss> => {
  const base = Edit.forTarget(edits, "base");
  const opIndices = new Map(edits.map((edit) => [edit.id, edit.opIndices]));
  if (base.length === 0 || system.some((part) => part.metadata?.[editedKey] === true)) {
    return [];
  }
  const kept = system.filter(skip);
  let parts = system.filter((part) => !skip(part));
  const misses: Array<Edit.Miss> = [];
  for (const edit of base) {
    switch (edit.mode) {
      case "append":
        parts.push(marked(edit.text ?? ""));
        break;
      case "prepend":
        parts.unshift(marked(edit.text ?? ""));
        break;
      case "replace":
        parts = [marked(edit.text ?? "")];
        break;
      case "patch": {
        const patch = edit.patch ?? [];
        const found = patch.map(() => false);
        const patched = parts.map((part) => {
          let text = part.text;
          patch.forEach((op, index) => {
            const applied = Edit.apply(text, [{ ...edit, patch: [op], on_miss: "warn" }]);
            if (applied.misses.length === 0) {
              found[index] = true;
              text = applied.text;
            }
          });
          return text === part.text
            ? part
            : { ...part, text, metadata: { ...part.metadata, [editedKey]: true } };
        });
        const missed = patch.flatMap((op, index): ReadonlyArray<Edit.Miss> => {
          if (found[index] === true) {
            return [];
          }
          const reason =
            Edit.apply("", [{ ...edit, patch: [op], on_miss: "warn" }]).misses[0]?.reason ??
            "found nothing";
          return [
            {
              edit: edit.id,
              op: opIndices.get(edit.id)?.[index] ?? index,
              skipped: edit.on_miss === "skip",
              reason,
            },
          ];
        });
        misses.push(...missed);
        if (edit.on_miss !== "skip" || missed.length === 0) {
          parts = patched;
        }
        break;
      }
    }
  }
  system.splice(0, system.length, ...parts, ...kept);
  return misses;
};
