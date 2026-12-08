import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Changesets from "../src/Changesets.ts";
import * as Version from "../src/Version.ts";

const v = (text: string) => Option.getOrThrow(Version.parse(text));

const parsed = (file: string, text: string) => Result.getOrThrow(Changesets.parse(file, text));
const failure = (file: string, text: string) =>
  Result.match(Changesets.parse(file, text), { onFailure: (error) => error.description, onSuccess: () => "parsed" });

const changeset = (name: string, bump: Version.Bump, summary: string, pullRequest?: number): Changesets.Changeset => ({
  name,
  bump,
  summary,
  pullRequest,
});

describe("Changesets", () => {
  it("reads the changesets format with agx as the one package", () => {
    expect(parsed("launch-gemini.md", '---\n"agx": minor\n---\n\nLaunch Gemini through agx.\n')).toEqual({
      name: "launch-gemini",
      bump: "minor",
      summary: "Launch Gemini through agx.",
    });
    expect(parsed("fix.md", "---\nagx: patch\n---\nKeep launches across restarts.\n\nMore detail.").summary).toBe(
      "Keep launches across restarts.\n\nMore detail.",
    );
  });

  it("refuses a changeset that does not raise agx's version", () => {
    expect(failure("a.md", "Launch Gemini.")).toBe("starts with no `---` frontmatter");
    expect(failure("a.md", '---\n"agx-hub": minor\n---\n\nX')).toBe('names "agx-hub"; name "agx"');
    expect(failure("a.md", '---\n"agx": minor\n"other": patch\n---\n\nX')).toBe('names 2 packages; name only "agx"');
    expect(failure("a.md", '---\n"agx": huge\n---\n\nX')).toBe('gives "huge"; give patch, minor or major');
    expect(failure("a.md", '---\n"agx": patch\n---\n\n')).toBe("has no summary under its frontmatter");
  });

  it("round-trips a new changeset and names its file from its summary", () => {
    const text = Changesets.render("major", "Rename the scope keys.");
    expect(text).toBe('---\n"agx": major\n---\n\nRename the scope keys.\n');
    expect(parsed("x.md", text).bump).toBe("major");
    expect(Changesets.fileName("Rename the scope keys, again!", [])).toBe("rename-the-scope-keys-again.md");
    expect(Changesets.fileName("Fix it", ["fix-it.md", "fix-it-2.md"])).toBe("fix-it-3.md");
    expect(Changesets.isChangesetFile("README.md")).toBe(false);
    expect(Changesets.isChangesetFile("config.json")).toBe(false);
  });

  it("raises the version by the largest pending bump", () => {
    expect(Changesets.releaseBump([])).toEqual(Option.none());
    expect(
      Changesets.releaseBump([
        changeset("a", "patch", "A"),
        changeset("b", "minor", "B"),
        changeset("c", "patch", "C"),
      ]),
    ).toEqual(Option.some("minor"));
  });

  it("writes a release's changelog entry by bump, linking pull requests", () => {
    const entry = Changesets.renderEntry({
      version: v("0.3.0"),
      previous: v("0.2.2"),
      date: "2026-12-09",
      repository: "acme/agx",
      changesets: [
        changeset("fix", "patch", "Keep launches across restarts.", 97),
        changeset("hub", "minor", "Release agx hub with agx.\n\nOne version for both."),
      ],
    });
    expect(entry).toBe(
      [
        "## [0.3.0](https://github.com/acme/agx/compare/v0.2.2...v0.3.0) (2026-12-09)",
        "",
        "### Minor changes",
        "",
        "- Release agx hub with agx.",
        "",
        "  One version for both.",
        "",
        "### Patch changes",
        "",
        "- Keep launches across restarts. ([#97](https://github.com/acme/agx/pull/97))",
      ].join("\n"),
    );
  });

  it("puts the entry above the newest release's and reads a release's entry back", () => {
    const changelog = [
      "# Changelog",
      "",
      "Intro.",
      "",
      "## [0.2.2](https://github.com/acme/agx/compare/v0.2.1...v0.2.2) (2026-12-06)",
      "",
      "### Bug Fixes",
      "",
      "* release 0.2.2",
      "",
      "## 0.1.0 (2026-12-02)",
      "",
      "* first",
      "",
    ].join("\n");
    const updated = Changesets.insertEntry(changelog, "## [0.3.0](x) (2026-12-09)\n\n### Minor changes\n\n- Hub.");
    expect(updated.split("\n").slice(0, 10)).toEqual([
      "# Changelog",
      "",
      "Intro.",
      "",
      "## [0.3.0](x) (2026-12-09)",
      "",
      "### Minor changes",
      "",
      "- Hub.",
      "",
    ]);
    expect(Changesets.entryOf(updated, "0.3.0")).toEqual(Option.some("### Minor changes\n\n- Hub."));
    expect(Changesets.entryOf(updated, "0.2.2")).toEqual(Option.some("### Bug Fixes\n\n* release 0.2.2"));
    expect(Changesets.entryOf(updated, "0.1.0")).toEqual(Option.some("* first"));
    expect(Changesets.entryOf(updated, "0.2")).toEqual(Option.none());
    expect(Changesets.insertEntry("# Changelog\n", "## 0.1.0")).toBe("# Changelog\n\n## 0.1.0\n");
  });

  it("sets package.json's version and leaves the rest as written", () => {
    const packageJson = '{\n  "name": "agx-workspace",\n  "version": "0.2.2",\n  "private": true\n}\n';
    expect(Changesets.setPackageVersion(packageJson, v("0.3.0"))).toEqual(
      Option.some('{\n  "name": "agx-workspace",\n  "version": "0.3.0",\n  "private": true\n}\n'),
    );
    expect(Changesets.setPackageVersion('{\n  "name": "x"\n}\n', v("0.3.0"))).toEqual(Option.none());
  });
});
