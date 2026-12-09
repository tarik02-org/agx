import * as Harness from "@agx-hub/domain/Harness";
import { describe, expect, it } from "@effect/vitest";
import * as McpEndpoint from "../src/McpEndpoint.ts";

describe("Harness.normalize", () => {
  it.each([
    ["claude-code", "claude-code"],
    ["Claude Code", "claude-code"],
    ["codex-mcp-client", "codex"],
    ["Codex", "codex"],
    ["opencode", "opencode"],
    ["cursor-vscode", "cursor"],
    ["Zed Editor", "zed-editor"],
    ["  --My Tool!! ", "my-tool"],
  ])("%s is %s", (raw, normalized) => {
    expect(Harness.normalize(raw)).toBe(normalized);
  });

  it("answers null when nothing is left", () => {
    expect(Harness.normalize("  !!! ")).toBeNull();
  });
});

describe("McpEndpoint.harnessOfBody", () => {
  it("reads the client name of an initialize request", () => {
    expect(
      McpEndpoint.harnessOfBody({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex-mcp-client" } },
      }),
    ).toBe("codex");
  });

  it("reads the client name from a request's _meta", () => {
    expect(
      McpEndpoint.harnessOfBody({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/clientInfo": { name: "Cursor", version: "1" } } },
      }),
    ).toBe("cursor");
  });

  it("answers null for a request that names no client", () => {
    expect(McpEndpoint.harnessOfBody({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })).toBeNull();
    expect(McpEndpoint.harnessOfBody([])).toBeNull();
  });
});
