/**
 * The audit log: every call of an upstream tool, and every change made through agx hub's own management tools, with who
 * made it, through which client and agent, and how it ended; never the arguments.
 */
import * as Schema from "effect/Schema";

/**
 * How a call ended:
 *
 * - `ok`, `error`: the upstream tool ran and answered a result or an error result;
 * - `failed`: agx hub could not reach the upstream server or it refused the request;
 * - `blocked`: the policy blocks the tool;
 * - `approval_required`: an `ask` tool waits for an approval in the web app;
 * - `denied`: the user declined the call when asked.
 */
export const Outcome = Schema.Literals([
  "ok",
  "error",
  "failed",
  "cancelled",
  "timed_out",
  "blocked",
  "approval_required",
  "denied",
]);
export type Outcome = typeof Outcome.Type;

/**
 * Which agent made a call, as its session said: the harness (`claude-code`, `codex`: the launcher's `X-Agx-Harness`,
 * else the MCP `clientInfo`), the harness definition its launcher started (`codex-lb`, `X-Agx-Harness-Definition`),
 * the agent's own name and version (its MCP `clientInfo`), and the launch it belongs to (`X-Agx-Launch`). Each is
 * `null` where unknown.
 */
export const Agent = Schema.Struct({
  harness: Schema.NullOr(Schema.String),
  harnessDefinition: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  launch: Schema.NullOr(Schema.String),
});
export interface Agent extends Schema.Schema.Type<typeof Agent> {}

export const unknownAgent: Agent = { harness: null, harnessDefinition: null, name: null, version: null, launch: null };

/** The value the `server` filter and facet use for agx hub's own management tools; no resource ID can be it. */
export const hubServer = "@agx-hub";

/**
 * Where a page of the audit log continues: after the entry carrying it, in the log's order (newest first, by time,
 * then ID). Opaque to the web app.
 */
export const Cursor = Schema.String.check(Schema.isPattern(/^[0-9]{1,20}\.[0-9]{1,20}$/));

/** One call of an upstream tool: who made it, from where and through which agent, to what, and how it ended. */
export const Entry = Schema.Struct({
  id: Schema.String,
  user: Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String }),
  /** The client it came through, by its name then; `null` for a change made in the web app. */
  client: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
  agent: Agent,
  /** The upstream server; `null` for agx hub's own management tools. */
  resourceId: Schema.NullOr(Schema.String),
  tool: Schema.String,
  outcome: Outcome,
  durationMs: Schema.Int,
  createdAt: Schema.DateTimeUtcFromString,
  /** The next page starts after this entry (`Filter.before`). */
  cursor: Cursor,
});
export interface Entry extends Schema.Schema.Type<typeof Entry> {}

/** Up to 50 values of one filter; a query parameter given once is one value. */
const values = <S extends Schema.Top>(value: S) =>
  Schema.optionalKey(Schema.Array(value).check(Schema.isMaxLength(50)));
const FilterValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/**
 * Which calls to list: a filter keeps the calls matching any of its values, and a call must pass every filter given.
 * `server` takes resource IDs and `hubServer`; `harness` matches an agent's name, else its harness.
 */
export const Filter = Schema.Struct({
  user: values(FilterValue),
  client: values(FilterValue),
  server: values(FilterValue),
  tool: values(FilterValue),
  harness: values(FilterValue),
  outcome: values(Outcome),
  /** Only the calls after the entry with this cursor: the next page. */
  before: Schema.optionalKey(Cursor),
});
export interface Filter extends Schema.Schema.Type<typeof Filter> {}

export const Query = Schema.Struct({
  ...Filter.fields,
  limit: Schema.optionalKey(
    Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 500 })),
  ),
});

/** The values the audit log's filters may take: what the calls one may see hold. */
export const Facets = Schema.Struct({
  users: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String })),
  clients: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** Resource IDs, and `hubServer` once agx hub's own tools were called. */
  servers: Schema.Array(Schema.String),
  /** Each tool with the server it was called on (`hubServer` for agx hub's own). */
  tools: Schema.Array(Schema.Struct({ server: Schema.String, tool: Schema.String })),
  /** What `harness` matches (an agent's name, else its harness), with its harness when known. */
  harnesses: Schema.Array(Schema.Struct({ name: Schema.String, harness: Schema.NullOr(Schema.String) })),
  outcomes: Schema.Array(Outcome),
});
export interface Facets extends Schema.Schema.Type<typeof Facets> {}
