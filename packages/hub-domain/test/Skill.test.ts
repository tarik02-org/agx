import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Skill from "../src/Skill.ts";

describe("renameSkillMd", () => {
  it("rewrites the name and keeps comments, order, quoting and the body", () => {
    const skillMd = [
      "---",
      "# who maintains it",
      "name: alpha # the directory's name",
      'description: "Tidies: things"',
      "metadata:",
      "  owner: platform",
      "---",
      "# Alpha",
      "",
      "name: not frontmatter",
      "",
    ].join("\n");
    expect(Skill.renameSkillMd(skillMd, "tidy")).toEqual(
      Option.some(
        [
          "---",
          "# who maintains it",
          "name: tidy # the directory's name",
          'description: "Tidies: things"',
          "metadata:",
          "  owner: platform",
          "---",
          "# Alpha",
          "",
          "name: not frontmatter",
          "",
        ].join("\n"),
      ),
    );
  });

  it("rewrites a name written in any YAML style, keeping its style", () => {
    // a quoted key and a folded scalar: a line-based rewrite would miss both
    expect(Skill.renameSkillMd("---\ndescription: d\n'name': >-\n  alpha\n---\nbody\n", "tidy")).toEqual(
      Option.some("---\ndescription: d\n'name': >-\n  tidy\n---\nbody\n"),
    );
  });

  it("adds a name first when the frontmatter has none", () => {
    expect(Skill.renameSkillMd("---\ndescription: Tidies things\n---\nbody\n", "tidy")).toEqual(
      Option.some("---\nname: tidy\ndescription: Tidies things\n---\nbody\n"),
    );
    expect(Skill.renameSkillMd("---\n---\nbody\n", "tidy")).toEqual(Option.some("---\nname: tidy\n---\nbody\n"));
  });

  it("adds a frontmatter block when there is none", () => {
    expect(Skill.renameSkillMd("# Tidy\n", "tidy")).toEqual(Option.some("---\nname: tidy\n---\n# Tidy\n"));
  });

  it("keeps CRLF line endings", () => {
    expect(Skill.renameSkillMd("---\r\nname: alpha\r\ndescription: d\r\n---\r\nbody\r\n", "tidy")).toEqual(
      Option.some("---\r\nname: tidy\r\ndescription: d\r\n---\r\nbody\r\n"),
    );
  });

  it("refuses frontmatter that is not a YAML mapping", () => {
    expect(Skill.renameSkillMd("---\nname: [unclosed\n---\nbody\n", "tidy")).toEqual(Option.none());
    expect(Skill.renameSkillMd("---\n- a\n- b\n---\nbody\n", "tidy")).toEqual(Option.none());
  });
});
