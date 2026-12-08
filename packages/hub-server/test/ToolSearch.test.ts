import { describe, expect, it } from "@effect/vitest";
import * as ToolSearch from "../src/ToolSearch.ts";

const tool = (server: string, name: string, description = "", title?: string): ToolSearch.Candidate => ({
  server,
  name,
  title,
  description,
});

const names = (candidates: ReadonlyArray<ToolSearch.Candidate>) =>
  candidates.map((candidate) => `${candidate.server}/${candidate.name}`);

describe("ToolSearch", () => {
  it("tokenizes on non-alphanumerics and camelCase and snake_case boundaries, lowercased", () => {
    expect(ToolSearch.tokenize("create_issue")).toEqual(["create", "issue"]);
    expect(ToolSearch.tokenize("createIssue")).toEqual(["create", "issue"]);
    expect(ToolSearch.tokenize("get-HTTPServer v2.list")).toEqual(["get", "http", "server", "v2", "list"]);
    expect(ToolSearch.tokenize("  Files a NEW issue! ")).toEqual(["files", "a", "new", "issue"]);
    expect(ToolSearch.tokenize("")).toEqual([]);
  });

  it("ranks an exact token over a prefix over an overlap", () => {
    const candidates = [
      tool("s", "reissue_ticket"), // overlap: "issue" inside "reissue"
      tool("s", "issues_list"), // prefix: "issue" starts "issues"
      tool("s", "close_issue"), // exact
      tool("s", "unrelated"),
    ];
    expect(names(ToolSearch.rank(candidates, "issue"))).toEqual(["s/close_issue", "s/issues_list", "s/reissue_ticket"]);
    expect(ToolSearch.matchQuality("issue", "issue")).toBeGreaterThan(ToolSearch.matchQuality("issue", "issues"));
    expect(ToolSearch.matchQuality("issue", "issues")).toBeGreaterThan(ToolSearch.matchQuality("issue", "reissue"));
    // a longer query token overlaps a shorter field token too (plurals)
    expect(ToolSearch.matchQuality("issues", "issue")).toBe(1);
    // one-letter prefixes and short overlaps do not count
    expect(ToolSearch.matchQuality("i", "issue")).toBe(0);
    expect(ToolSearch.matchQuality("ss", "issue")).toBe(0);
  });

  it("weights the name and title over the description", () => {
    const inName = tool("s", "deploy", "Ships it");
    const inTitle = tool("s", "ship", "Ships it", "Deploy the app");
    const inDescription = tool("s", "release", "Runs a deploy");
    expect(ToolSearch.score(["deploy"], inName)).toBe(
      ToolSearch.nameWeight * ToolSearch.score(["deploy"], inDescription),
    );
    expect(names(ToolSearch.rank([inDescription, inTitle, inName], "deploy"))).toEqual([
      "s/deploy",
      "s/ship",
      "s/release",
    ]);
    // the description counts on top of the name: both beat the name alone
    expect(ToolSearch.score(["deploy"], tool("s", "deploy", "Deploy now"))).toBeGreaterThan(
      ToolSearch.score(["deploy"], inName),
    );
  });

  it("sums the query's tokens and leaves out tools no token matches", () => {
    const candidates = [
      tool("beta", "search_issues", "Searches the issue tracker"),
      tool("beta", "create_issue", "Files a new issue in the tracker"),
      tool("beta", "delete_repo", "Deletes a repository"),
    ];
    expect(names(ToolSearch.rank(candidates, "file new issue"))).toEqual(["beta/create_issue", "beta/search_issues"]);
    expect(ToolSearch.rank(candidates, "nothing matches")).toEqual([]);
  });

  it("breaks ties by server ID, then tool name, whatever the input order", () => {
    const candidates = [
      tool("zeta", "list"),
      tool("alpha", "list_b"),
      tool("alpha", "list_a"),
      tool("beta", "list"),
      tool("alpha", "list"),
    ];
    const expected = ["alpha/list", "alpha/list_a", "alpha/list_b", "beta/list", "zeta/list"];
    expect(names(ToolSearch.rank(candidates, "list"))).toEqual(expected);
    expect(names(ToolSearch.rank([...candidates].reverse(), "list"))).toEqual(expected);
  });

  it("lists every tool for an empty query, by server ID then tool name", () => {
    const candidates = [tool("b", "two"), tool("a", "zed"), tool("b", "one"), tool("a", "alpha")];
    expect(names(ToolSearch.rank(candidates, ""))).toEqual(["a/alpha", "a/zed", "b/one", "b/two"]);
    expect(names(ToolSearch.rank(candidates, "  _- "))).toEqual(["a/alpha", "a/zed", "b/one", "b/two"]);
  });
});
