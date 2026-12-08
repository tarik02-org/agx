import { Selection } from "@agx-hub/domain";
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
      tags: ["project:api", "work"],
      harness: null,
      harnessName: null,
    });
  });

  it("take a remote alone, and nothing when no header is sent", () => {
    expect(parse({ "x-agx-git-remote": "https%3A%2F%2Fgithub.com%2Facme%2Fapi" }).context).toEqual(
      Selection.Context.cases.GitRemote.make({ gitRemote: "https://github.com/acme/api" }),
    );
    expect(parse({})).toEqual({
      context: Selection.Context.cases.None.make({}),
      tags: [],
      harness: null,
      harnessName: null,
    });
  });

  it("read the launcher's harness, as agx hub names it, and its definition's name", () => {
    expect(parse({ "X-Agx-Harness": "claude", "X-Agx-Harness-Name": "claude-cpa" })).toMatchObject({
      harness: "claude-code",
      harnessName: "claude-cpa",
    });
    expect(parse({ "x-agx-harness": "pi", "x-agx-harness-name": "codex-lb" })).toMatchObject({
      harness: "pi",
      harnessName: "codex-lb",
    });
  });

  it("ignore malformed values and agx hub's own tag keys", () => {
    expect(
      parse({
        "x-agx-cwd": "relative%2Fdir",
        "x-agx-git-remote": "%E0%A4%A",
        "x-agx-tags": "machine%3Abuild-server,harness%3Acodex,harness-name%3Acodex-lb,%ZZ,,ok,Not%20A%20Tag",
        "x-agx-harness": "Claude Code",
        "x-agx-harness-name": "codex/lb",
      }),
    ).toEqual({ context: Selection.Context.cases.None.make({}), tags: ["ok"], harness: null, harnessName: null });
    expect(parse({ "x-agx-cwd": "%2Fwork%2Fa", "x-agx-git-remote": "%" }).context).toEqual(
      Selection.Context.cases.Path.make({ path: "/work/a" }),
    );
  });

  it("let a path's Git remote match remote conditions beside path ones", () => {
    const where = {
      context: Selection.Context.cases.Path.make({ path: "/work/acme/api", gitRemote: "git@github.com:acme/api.git" }),
      tags: [],
    };
    expect(SelectionEngine.matchConditions({ path: ["/work/acme"], gitRemote: ["github.com/acme/*"] }, where)).toEqual({
      path: ["/work/acme"],
      gitRemote: ["github.com/acme/*"],
    });
  });
});
