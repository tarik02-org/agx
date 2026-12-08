import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

/** Tables whose rows are deleted by setting `deleted_at`. */
const softDeleted = [
  "resources",
  "bundles",
  "rules",
  "skill_sources",
  "teams",
  "machines",
  "upstream_credentials",
] as const;

/** Tables whose rows count only while the soft-deleted row they reference is not deleted. */
const children = [
  "rule_targets",
  "bundle_items",
  "skill_imports",
  "skill_versions",
  "upstream_server_secrets",
  "upstream_oauth_clients",
  "secret_requests",
  "instruction_versions",
  "api_tokens",
  "oauth_grant_settings",
  "tool_approvals",
  "team_members",
] as const;

/** The only modules that read these tables themselves: the subqueries everyone else reads, and the purge. */
const exempt = new Set(["Live.ts", "Cleanup.ts"]);

/** Statements that mean every row, deleted or not, say so; the audit log naming a deleted machine, for one. */
const everyRow = "deleted rows too";

/** The SQL around `index`: the template literal it is in, between the backticks before and after it. */
const statementAt = (source: string, index: number) =>
  source.slice(source.lastIndexOf("`", index) + 1, source.indexOf("`", index));

const findings = (file: string, source: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  const report = (index: number, what: string) => {
    const line = source.slice(0, index).split("\n").length;
    found.push(`${file}:${line}: ${what}`);
  };
  for (const table of [...softDeleted, ...children]) {
    for (const match of source.matchAll(new RegExp(String.raw`\b(DELETE\s+)?(FROM|JOIN)\s+${table}\b`, "g"))) {
      const statement = statementAt(source, match.index);
      const deleting = match[1] !== undefined;
      if (statement.includes(everyRow) || (deleting && !softDeleted.some((soft) => soft === table))) {
        continue;
      }
      report(
        match.index,
        deleting
          ? `deletes ${table} rows for good; set deleted_at instead (only the cleanup worker removes them)`
          : `reads ${table} directly; read Live's subquery instead`,
      );
    }
  }
  for (const table of softDeleted) {
    for (const match of source.matchAll(new RegExp(String.raw`\bUPDATE\s+${table}\b`, "g"))) {
      if (!statementAt(source, match.index).includes("deleted_at")) {
        report(match.index, `updates ${table} without saying whether deleted rows count (deleted_at)`);
      }
    }
  }
  return found;
};

describe("Live", () => {
  it.effect("is how the server reads soft-deleted tables and the rows hanging off them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(import.meta.dirname, "..", "src");
      const files = (yield* fs.readDirectory(directory)).filter((file) => file.endsWith(".ts") && !exempt.has(file));
      const all = yield* Effect.forEach(files, (file) =>
        Effect.map(fs.readFileString(path.join(directory, file)), (source) => findings(file, source)),
      );
      expect(all.flat()).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );
});
