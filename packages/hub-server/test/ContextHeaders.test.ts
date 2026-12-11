import * as Selection from "@agx-hub/domain/Selection";
import { describe, expect, it } from "@effect/vitest";
import * as Headers from "effect/http/Headers";
import * as McpContexts from "../src/McpContexts.ts";
import * as SelectionEngine from "../src/SelectionEngine.ts";

const parse = (headers: Record<string, string>) => McpContexts.fromHeaders(Headers.fromInput(headers));

describe("context headers", () => {
  it("read a percent-encoded path, Git remote and tags", () => {
    expect(
      parse({
        "X-Agx-Cwd": encodeURIComponent("/work/acme/my api"),
        "X-Agx-Git-Remote": encodeURIComponent("git@github.com:acme/api.git"),
        "X-Agx-Tags": ["project:api", "team:a,b", " work "].map(encodeURIComponent).join(","),
      }),
    ).toEqual({
      context: Selection.Context.cases.Path.make({
        path: "/work/acme/my api",
        gitRemote: "git@github.com:acme/api.git",
      }),
      signals: ["project:api", "work"],
      harness: null,
      harnessDefinition: null,
    });
  });

  it("take a remote alone, and nothing when no header is sent", () => {
    expect(parse({ "x-agx-git-remote": "https%3A%2F%2Fgithub.com%2Facme%2Fapi" }).context).toEqual(
      Selection.Context.cases.GitRemote.make({ gitRemote: "https://github.com/acme/api" }),
    );
    expect(parse({})).toEqual({
      context: Selection.Context.cases.None.make({}),
      signals: [],
      harness: null,
      harnessDefinition: null,
    });
  });

  it("read the launcher's harness, as agx hub names it, and its definition", () => {
    expect(parse({ "X-Agx-Harness": "claude-code", "X-Agx-Harness-Definition": "claude-cpa" })).toMatchObject({
      harness: "claude-code",
      harnessDefinition: "claude-cpa",
    });
    expect(parse({ "x-agx-harness": "pi", "x-agx-harness-definition": "codex-lb" })).toMatchObject({
      harness: "pi",
      harnessDefinition: "codex-lb",
    });
  });

  it("ignore malformed values and agx hub's own tag keys", () => {
    expect(
      parse({
        "x-agx-cwd": "relative%2Fdir",
        "x-agx-git-remote": "%E0%A4%A",
        "x-agx-tags": "client%3Abuild-server,harness%3Acodex,harness-def%3Acodex-lb,%ZZ,,ok,Not%20A%20Tag",
        "x-agx-harness": "Claude Code",
        "x-agx-harness-definition": "codex/lb",
      }),
    ).toEqual({
      context: Selection.Context.cases.None.make({}),
      signals: ["ok"],
      harness: null,
      harnessDefinition: null,
    });
    expect(parse({ "x-agx-cwd": "%2Fwork%2Fa", "x-agx-git-remote": "%" }).context).toEqual(
      Selection.Context.cases.Path.make({ path: "/work/a" }),
    );
  });

  it("let a path's Git remote match remote conditions beside path ones", () => {
    const where = {
      context: Selection.Context.cases.Path.make({ path: "/work/acme/api", gitRemote: "git@github.com:acme/api.git" }),
      signals: [],
    };
    expect(SelectionEngine.matchConditions({ path: ["/work/acme"], gitRemote: ["github.com/acme/*"] }, where)).toEqual({
      path: ["/work/acme"],
      gitRemote: ["github.com/acme/*"],
    });
  });
});
