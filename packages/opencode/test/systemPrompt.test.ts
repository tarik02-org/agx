import assert from "node:assert/strict";
import { test } from "node:test";

import type * as Edit from "agx-system-prompt/Edit";

import { applyBase, editedKey, toEdit } from "../src/systemPrompt.ts";

type Part = { type: "text"; text: string; metadata?: Record<string, unknown> };

const isInstructions = (part: { metadata?: Record<string, unknown> | undefined }) =>
  part.metadata?.["agx.instructions"] === true;

const run = (system: Array<Part>, edits: ReadonlyArray<Edit.Edit>) => {
  const misses = applyBase(system, edits, isInstructions);
  return { texts: system.map((part) => part.text), misses };
};

const opencode = (): Array<Part> => [
  { type: "text", text: "You are OpenCode.\n\n# Tone\nBe chatty.\n" },
  { type: "text", text: "Environment: linux." },
  { type: "text", text: "AGX", metadata: { "agx.instructions": true } },
];

await test("appends and prepends add parts around OpenCode's own", () => {
  const { texts, misses } = run(opencode(), [
    { id: "a", target: "base", mode: "append", text: "Appended." },
    { id: "p", target: "base", mode: "prepend", text: "First." },
    { id: "h", target: "host", mode: "append", text: "Host only." },
  ]);
  assert.deepEqual(texts, [
    "First.",
    "You are OpenCode.\n\n# Tone\nBe chatty.\n",
    "Environment: linux.",
    "Appended.",
    "AGX",
  ]);
  assert.deepEqual(misses, []);
});

await test("a replace puts one part in place of OpenCode's", () => {
  const { texts } = run(opencode(), [{ id: "r", target: "base", mode: "replace", text: "Whole." }]);
  assert.deepEqual(texts, ["Whole.", "AGX"]);
});

await test("a patch edits each part and misses only when no part matches", () => {
  const { texts, misses } = run(opencode(), [
    {
      id: "lean",
      target: "base",
      mode: "patch",
      patch: [
        { op: "remove_section", heading: "# Tone" },
        { op: "replace", match: "linux", with: "acme-os" },
        { op: "replace", match: "absent", with: "x" },
      ],
    },
  ]);
  assert.deepEqual(texts, ["You are OpenCode.\n\n", "Environment: acme-os.", "AGX"]);
  assert.equal(misses.length, 1);
  assert.equal(misses[0]?.op, 2);
});

await test("a patch with on_miss skip leaves everything as it was on a miss", () => {
  const { texts, misses } = run(opencode(), [
    {
      id: "strict",
      target: "base",
      mode: "patch",
      on_miss: "skip",
      patch: [
        { op: "replace", match: "linux", with: "acme-os" },
        { op: "replace", match: "absent", with: "x" },
      ],
    },
  ]);
  assert.deepEqual(texts, [
    "You are OpenCode.\n\n# Tone\nBe chatty.\n",
    "Environment: linux.",
    "AGX",
  ]);
  assert.equal(misses[0]?.skipped, true);
});

await test("a request already edited is left alone", () => {
  const parts = opencode();
  const edits: ReadonlyArray<Edit.Edit> = [
    { id: "a", target: "base", mode: "append", text: "Appended." },
  ];
  run(parts, edits);
  const { texts } = run(parts, edits);
  assert.equal(texts.filter((text) => text === "Appended.").length, 1);
  assert.ok(parts.some((part) => part.metadata?.[editedKey] === true));
});

await test("misses name operations by their place in the daemon's patch", () => {
  const edit = toEdit({
    id: "lean",
    target: "base",
    mode: "patch",
    text: "",
    order: 0,
    onMiss: "warn",
    patch: [
      { op: "regex", heading: "", match: "", with: "", all: false, anchor: "", text: "" },
      { op: "replace", heading: "", match: "absent", with: "x", all: false, anchor: "", text: "" },
    ],
  });
  const { misses } = run(opencode(), [edit]);
  assert.equal(misses.length, 1);
  assert.equal(misses[0]?.op, 1);
});
