import * as Skill from "@agx-hub/domain/Skill";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import {
  changesBetween,
  diffInputOf,
  draftFilesOf,
  rebased,
  renamed,
  takeAll,
  takeOne,
  withFile,
  withText,
} from "../src/lib/skill-files.ts";
import type { Files, FileState } from "../src/lib/skill-files.ts";

const textFile = (path: string, text: string, executable = false): FileState => ({
  path,
  executable,
  text,
  hash: `h-${path}-${text.length}`,
  upload: null,
  size: text.length,
});

const binary = (path: string, hash: string): FileState => ({
  path,
  executable: false,
  text: null,
  hash,
  upload: null,
  size: 3,
});

const filesOf = (...files: ReadonlyArray<FileState>): Files => new Map(files.map((file) => [file.path, file]));

const skillMd = (name: string, body = "") => `---\nname: ${name}\ndescription: Does it\n---\n\n${body}`;

describe("skill files", () => {
  const base = filesOf(textFile("SKILL.md", skillMd("tidy")), textFile("guide.md", "v1\n"), binary("logo.png", "aaa"));

  it("finds what a draft changed, and nothing for an untouched one", () => {
    expect(changesBetween(base, base)).toEqual([]);
    // typing the same text back is no change
    expect(changesBetween(base, withText(withText(base, "guide.md", "v2\n"), "guide.md", "v1\n"))).toEqual([]);

    const draft = withFile(
      renamed(withText(base, "guide.md", "v2\n"), "logo.png", "assets/logo.png"),
      "run.sh",
      textFile("run.sh", "#!/bin/sh\n", true),
    );
    expect(changesBetween(base, draft).map((change) => [change.path, change.kind])).toEqual([
      ["assets/logo.png", "added"],
      ["guide.md", "modified"],
      ["logo.png", "deleted"],
      ["run.sh", "added"],
    ]);
    // the executable flag alone is a change
    const flagged = withFile(base, "guide.md", { ...textFile("guide.md", "v1\n"), executable: true });
    expect(changesBetween(base, flagged).map((change) => change.kind)).toEqual(["modified"]);
  });

  it("builds diff sides, with a line for binary files", () => {
    const [deleted] = changesBetween(base, withFile(base, "logo.png", null));
    expect(deleted === undefined ? null : diffInputOf(deleted)).toMatchObject({
      oldFile: { name: "logo.png", contents: "(binary file, 3 bytes)\n" },
      newFile: null,
    });
  });

  it("sends text as text, uploads as bytes and untouched binary files by their blob", () => {
    const draft = withFile(base, "icon.png", { ...binary("icon.png", ""), hash: null, upload: "AQID" });
    expect(draftFilesOf(draft).map((file) => [file.path, file.content])).toEqual([
      ["SKILL.md", Skill.FileContent.cases.Text.make({ text: skillMd("tidy") })],
      ["guide.md", Skill.FileContent.cases.Text.make({ text: "v1\n" })],
      ["logo.png", Skill.FileContent.cases.Stored.make({ hash: "aaa" })],
      ["icon.png", Skill.FileContent.cases.Upload.make({ base64: "AQID" })],
    ]);
  });

  it("takes upstream files into a fork under the fork's own name", () => {
    const upstream = filesOf(textFile("SKILL.md", skillMd("alpha", "new body\n")), textFile("guide.md", "v3\n"));
    const all = takeAll(upstream, "tidy", "alpha");
    expect(all.get("SKILL.md")?.text).toBe(skillMd("tidy", "new body\n"));
    expect([...all.keys()]).toEqual(["SKILL.md", "guide.md"]);

    const one = takeOne(base, upstream, "guide.md", "tidy", "alpha");
    expect(changesBetween(base, one).map((change) => [change.path, change.after?.text])).toEqual([
      ["guide.md", "v3\n"],
    ]);
    // a file upstream does not have is removed when taken
    expect(takeOne(base, upstream, "logo.png", "tidy", "alpha").has("logo.png")).toBe(false);
    expect(Skill.renameSkillMd("no frontmatter", "x")).toEqual(Option.some("---\nname: x\n---\nno frontmatter"));
  });

  it("moves a draft onto a newer version, keeping its changes and naming the conflicts", () => {
    const head = withFile(withText(base, "guide.md", "v2\n"), "notes.md", textFile("notes.md", "new\n"));
    const draft = withFile(
      withText(withText(base, "guide.md", "mine\n"), "SKILL.md", skillMd("tidy", "Body")),
      "logo.png",
      null,
    );
    const { files, conflicts } = rebased(base, draft, head);
    expect(files.get("guide.md")?.text).toBe("mine\n");
    expect(files.get("SKILL.md")?.text).toBe(skillMd("tidy", "Body"));
    expect(files.has("logo.png")).toBe(false);
    expect(files.get("notes.md")?.text).toBe("new\n");
    expect(conflicts).toEqual(["guide.md"]);
  });

  it("finds no conflict where the draft and the newer version made the same change", () => {
    const head = withText(base, "guide.md", "same\n");
    const draft = withText(base, "guide.md", "same\n");
    expect(rebased(base, draft, head).conflicts).toEqual([]);
  });
});
