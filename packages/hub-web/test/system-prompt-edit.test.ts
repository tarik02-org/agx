import { describe, expect, it } from "@effect/vitest";
import * as Edits from "../src/components/system-prompt-edit.ts";

const prompt = ["# Agent", "", "## Personality", "Be cheerful.", "", "## Tools", "Use tools."].join("\n");

const patchValues = (patch: Array<Edits.OpValues>, overrides: Partial<Edits.Values> = {}): Edits.Values => ({
  ...Edits.blank,
  mode: "patch",
  patch,
  ...overrides,
});

describe("system prompt edit values", () => {
  it("round-trips a patch spec through the form's values", () => {
    const spec = {
      target: "base" as const,
      mode: "patch" as const,
      content: "",
      patch: [
        { op: "remove_section" as const, heading: "## Personality" },
        { op: "replace" as const, match: "Use", with: "Prefer", all: true },
        { op: "replace" as const, match: "a", with: "b" },
        { op: "insert_after" as const, anchor: "# Agent", text: "\nHello." },
      ],
      order: 10,
      onMiss: "skip" as const,
    };
    expect(Edits.specOf(Edits.valuesOf(spec))).toEqual(spec);
  });

  it("saves text only outside a patch and operations only in one", () => {
    const op = { ...Edits.blankOp("replace"), match: "x", with: "y" };
    expect(Edits.specOf({ ...Edits.blank, mode: "append", content: "Extra", patch: [op] })).toEqual({
      target: "base",
      mode: "append",
      content: "Extra",
      patch: [],
      order: 500,
      onMiss: "warn",
    });
    expect(Edits.specOf(patchValues([op], { content: "left over" }))).toMatchObject({
      content: "",
      patch: [{ op: "replace", match: "x", with: "y" }],
    });
  });

  it("keeps only the fields of an operation's kind", () => {
    const values = { ...Edits.blankOp("insert_before"), heading: "## Old", match: "m", anchor: "A", text: "T" };
    expect(Edits.opOf(values)).toEqual({ op: "insert_before", anchor: "A", text: "T" });
  });
});

/** The rules that do not hold for `values`, as the form shows them. */
const failing = (values: Edits.Values) =>
  Edits.rules(values)
    .filter(([, holds]) => !holds)
    .map(([path, , message]) => ({ path, message }));

const textEdit = (target: "base" | "host", mode: "append" | "prepend", content: string) => ({
  target,
  mode,
  content,
  patch: [],
  order: 1,
  onMiss: "warn" as const,
});

describe("system prompt edit rules", () => {
  it("asks for text to append and a whole-number order", () => {
    expect(failing({ ...Edits.blank, content: "  ", order: "1.5" })).toEqual([
      { path: ["order"], message: "Use a whole number; lower comes first" },
      { path: ["content"], message: "Write the text to add" },
    ]);
  });

  it("takes an order of an optional sign and decimal digits only", () => {
    expect(["10", " -5 ", "+7", "0"].map(Edits.orderOf)).toEqual([10, -5, 7, 0]);
    expect(["0x10", "1e2", "1.5", "", " ", "--1", "2000000"].map(Edits.orderOf)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("checks only the fields the mode shows", () => {
    const tooLong = "x".repeat(200_001);
    // The operations left over from a patch, malformed or too many, do not block saving text.
    const leftOver = Array.from({ length: 101 }, () => Edits.blankOp("replace"));
    expect(failing({ ...Edits.blank, mode: "append", content: "Extra", patch: leftOver })).toEqual([]);
    // Nor does text left over from another mode block a patch.
    expect(failing(patchValues([{ ...Edits.blankOp("replace"), match: "a" }], { content: tooLong }))).toEqual([]);
    expect(Edits.specOf(patchValues([{ ...Edits.blankOp("replace"), match: "a" }], { content: tooLong })).content).toBe(
      "",
    );
  });

  it("lets a replace be empty", () => {
    expect(failing({ ...Edits.blank, mode: "replace", content: "" })).toEqual([]);
  });

  it("puts each malformed operation's reason on the field it is about", () => {
    expect(
      failing(
        patchValues([
          { ...Edits.blankOp("remove_section"), heading: "Personality" },
          Edits.blankOp("replace"),
          Edits.blankOp("insert_after"),
          { ...Edits.blankOp("replace"), match: "ok" },
        ]),
      ),
    ).toEqual([
      { path: ["patch", 0, "heading"], message: 'Heading "Personality" is not a Markdown heading.' },
      { path: ["patch", 1, "match"], message: "Match is empty." },
      { path: ["patch", 2, "anchor"], message: "Anchor is empty." },
    ]);
  });

  it("asks a patch for an operation", () => {
    expect(failing(patchValues([]))).toEqual([{ path: ["patch"], message: "Add an operation" }]);
  });
});

describe("system prompt preview", () => {
  it("applies the form's patch and reports misses at their place in the form", () => {
    const result = Edits.preview(
      prompt,
      "tone",
      patchValues([
        { ...Edits.blankOp("remove_section"), heading: "## Personality" },
        Edits.blankOp("replace"),
        { ...Edits.blankOp("replace"), match: "Nowhere", with: "x" },
        { ...Edits.blankOp("replace"), match: "Use tools.", with: "Use tools sparingly." },
      ]),
    );
    expect(result.text).toBe(["# Agent", "", "## Tools", "Use tools sparingly."].join("\n"));
    expect(result.misses).toEqual([
      { edit: "tone", own: true, op: 1, reason: "Match is empty.", skipped: false, malformed: true },
      { edit: "tone", own: true, op: 2, reason: 'found no "Nowhere"', skipped: false, malformed: false },
    ]);
  });

  it("leaves the whole edit out when it skips on a miss", () => {
    const result = Edits.preview(
      prompt,
      "tone",
      patchValues(
        [
          { ...Edits.blankOp("remove_section"), heading: "## Personality" },
          { ...Edits.blankOp("insert_before"), anchor: "## Missing", text: "x" },
        ],
        { onMiss: "skip" },
      ),
    );
    expect(result.text).toBe(prompt);
    expect(result.misses).toEqual([
      { edit: "tone", own: true, op: 1, reason: 'found no anchor "## Missing"', skipped: true, malformed: false },
    ]);
  });

  it("applies the other edits of the target in their order around the form's", () => {
    const others = [
      { id: "first", spec: textEdit("base", "prepend", "Intro") },
      { id: "host-only", spec: textEdit("host", "append", "Host") },
      // The saved version of the edit being previewed gives way to the form's.
      { id: "tone", spec: textEdit("base", "append", "Stale") },
    ];
    const result = Edits.preview("Base", "tone", { ...Edits.blank, content: "Outro", order: "900" }, others);
    expect(result.text).toBe("Intro\n\nBase\n\nOutro");
  });
});
