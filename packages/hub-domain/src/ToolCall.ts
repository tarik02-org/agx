/**
 * Calls of upstream tools through agx hub: the approvals `ask` tools wait for, and the audit log of every call.
 */
import * as Schema from "effect/Schema";
import * as Client from "./Client.ts";
import * as Resource from "./Resource.ts";
import * as Rule from "./Rule.ts";

export const ApprovalId = Schema.String.check(Schema.isPattern(/^apv_[A-Za-z0-9_-]+$/)).pipe(
  Schema.brand("ApprovalId"),
);
export type ApprovalId = typeof ApprovalId.Type;

/**
 * `pending` until the user decides; an `approved` one lets the same call (same server, tool and arguments) run once
 * from the same client, within a short window after the decision.
 */
export const ApprovalStatus = Schema.Literals(["pending", "approved", "denied", "used", "expired"]);
export type ApprovalStatus = typeof ApprovalStatus.Type;

/**
 * The arguments of a call as the user is shown them: pretty JSON, values of secret-looking keys (`password`,
 * `apiKey`, `accessToken`, …) replaced, cut to a few kilobytes; `truncated` when something was cut.
 */
export const ArgumentsPreview = Schema.Struct({ text: Schema.String, truncated: Schema.Boolean });
export interface ArgumentsPreview extends Schema.Schema.Type<typeof ArgumentsPreview> {}

/**
 * What a user allows when they approve:
 *
 * - `once`: one call of an `ask` tool (the same arguments, shortly after);
 * - `session`: an `ask` tool, or a resource on request, for the rest of the harness's session (its context key), with
 *   no rule written;
 * - `hours`: a resource on request, through a rule of the user's that turns it on in the current place and expires
 *   after some hours;
 * - `always`: a resource on request, through a lasting rule of the user's that turns it on in the current place.
 *
 * `hours` and `always` write rules, and rules only turn things on and tighten; so an `ask` tool is allowed once or
 * for the session only, and allowing it for good means changing the server's own policy.
 */
export const GrantKind = Schema.Literals(["once", "session", "hours", "always"]);
export type GrantKind = typeof GrantKind.Type;

/** The grants an `ask` call may be answered with, and those of an access request. */
export const callGrants: ReadonlyArray<GrantKind> = ["once", "session"];
export const accessGrants: ReadonlyArray<GrantKind> = ["session", "hours", "always"];

/** The longest time-limited grant, in hours. */
export const maxGrantHours = 24 * 30;
export const GrantHours = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxGrantHours }));

/**
 * What the user is asked: to allow one `ask` call (`call`), or to turn on a resource that is on request for the
 * session that asked (`access`, an access request).
 */
export const ApprovalKind = Schema.Literals(["call", "access"]);
export type ApprovalKind = typeof ApprovalKind.Type;

/** A call of an `ask` tool, or an access request, waiting for, or past, the user's decision. */
export const Approval = Schema.Struct({
  id: ApprovalId,
  kind: ApprovalKind,
  client: Schema.Struct({ id: Client.ClientId, name: Schema.String }),
  /** The upstream server; `null` for a change made through agx hub's own management tools. */
  resourceId: Schema.NullOr(Resource.ResourceId),
  /** The server's name, or `agx hub`. */
  serverName: Schema.String,
  /** The tool; empty for an access request. */
  tool: Schema.String,
  /** The call's arguments, kept encrypted; `null` for access requests and approvals made before agx hub kept them. */
  arguments: Schema.NullOr(ArgumentsPreview),
  /** An access request's connection of the server (`default` unless another was asked for); `null` for calls. */
  connection: Schema.NullOr(Resource.ConnectionName),
  /** Why the agent asks for access, in its words; `null` for calls. */
  reason: Schema.NullOr(Schema.String),
  /** Where `hours` and `always` turn it on: the conditions of the rule they write. `null` for calls. */
  place: Schema.NullOr(Rule.Conditions),
  status: ApprovalStatus,
  /** What an approved one allowed. */
  grant: Schema.NullOr(GrantKind),
  createdAt: Schema.DateTimeUtcFromString,
  decidedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** Until when a pending one may be decided, or an approved call allows its retry. */
  expiresAt: Schema.DateTimeUtcFromString,
});
export interface Approval extends Schema.Schema.Type<typeof Approval> {}

/**
 * The user's answer: deny, or approve with a grant (`once` for a call and `session` for an access request when left
 * out); `hours` takes how many.
 */
export const Decision = Schema.Struct({
  approve: Schema.Boolean,
  grant: Schema.optionalKey(GrantKind),
  hours: Schema.optionalKey(GrantHours),
});
export interface Decision extends Schema.Schema.Type<typeof Decision> {}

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
 * Which agent made a call, as its connection said: the built-in harness (`claude-code`, `codex`; the launcher's
 * `X-Agx-Harness`, else the MCP `clientInfo`), its name (the launcher's harness definition, `codex-lb`, else the
 * MCP client's own name) and version, and the session it named in `X-Agx-Session`. Each is `null` where unknown, and for
 * calls recorded before agx hub kept them.
 */
export const Agent = Schema.Struct({
  harness: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  session: Schema.NullOr(Schema.String),
});
export interface Agent extends Schema.Schema.Type<typeof Agent> {}

export const unknownAgent: Agent = { harness: null, name: null, version: null, session: null };

/** The value the `server` filter and facet use for agx hub's own management tools; no resource ID can be it. */
export const hubServer = "@agx-hub";

/**
 * Where a page of the audit log continues: after the entry carrying it, in the log's order (newest first, by time,
 * then ID). Opaque to the web app.
 */
export const AuditCursor = Schema.String.check(Schema.isPattern(/^[0-9]{1,20}\.[0-9]{1,20}$/));

/** One call of an upstream tool: who made it, from where and through which agent, to what, and how it ended. */
export const AuditEntry = Schema.Struct({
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
  /** The next page starts after this entry (`AuditFilter.before`). */
  cursor: AuditCursor,
});
export interface AuditEntry extends Schema.Schema.Type<typeof AuditEntry> {}

/** Up to 50 values of one filter; a query parameter given once is one value. */
const values = <S extends Schema.Top>(value: S) =>
  Schema.optionalKey(Schema.Array(value).check(Schema.isMaxLength(50)));
const FilterValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/**
 * Which calls to list: a filter keeps the calls matching any of its values, and a call must pass every filter given.
 * `server` takes resource IDs and `hubServer`; `harness` matches an agent's name, else its harness.
 */
export const AuditFilter = Schema.Struct({
  user: values(FilterValue),
  client: values(FilterValue),
  server: values(FilterValue),
  tool: values(FilterValue),
  harness: values(FilterValue),
  outcome: values(Outcome),
  /** Only the calls after the entry with this cursor: the next page. */
  before: Schema.optionalKey(AuditCursor),
});
export interface AuditFilter extends Schema.Schema.Type<typeof AuditFilter> {}

export const AuditQuery = Schema.Struct({
  ...AuditFilter.fields,
  limit: Schema.optionalKey(
    Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 500 })),
  ),
});

/** The values the audit log's filters may take: what the calls one may see hold. */
export const AuditFacets = Schema.Struct({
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
export interface AuditFacets extends Schema.Schema.Type<typeof AuditFacets> {}

export class ApprovalNotFound extends Schema.TaggedError<ApprovalNotFound>()(
  "ApprovalNotFound",
  { approvalId: Schema.String },
  { httpApiStatus: 404 },
) {}
