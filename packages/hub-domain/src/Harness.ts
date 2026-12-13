import * as Schema from "effect/Schema";

/**
 * A harness as agx hub names it: `claude-code`, `codex`, `opencode`, `cursor`, or, for any other client, its own name
 * as a slug. A connection's context carries it as the signal `harness:<name>` (`ContextSignal.harness`).
 */
export const HarnessName = Schema.Trimmed.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/, {
    message: "Use up to 64 lowercase letters, digits and . _ -, starting with a letter or digit",
  }),
);
export type HarnessName = typeof HarnessName.Type;

/** The harnesses agx hub knows by name, which pickers offer. */
export const known: ReadonlyArray<HarnessName> = ["claude-code", "codex", "opencode", "pi", "acp", "cursor"];

const aliases: ReadonlyArray<readonly [RegExp, HarnessName]> = [
  [/claude[\s_-]*code/, "claude-code"],
  [/codex/, "codex"],
  [/opencode/, "opencode"],
  [/cursor/, "cursor"],
];

/**
 * The harness a client name stands for: the MCP `clientInfo.name` a client sends (`claude-code`, `codex-mcp-client`,
 * `Cursor`), or the name an OAuth client registered with. `null` when nothing of it is left.
 */
export const normalize = (raw: string): HarnessName | null => {
  const lower = raw.trim().toLowerCase();
  const alias = aliases.find(([pattern]) => pattern.test(lower));
  if (alias !== undefined) {
    return alias[1];
  }
  const slug = lower
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug.length === 0 ? null : slug;
};
