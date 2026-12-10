/**
 * The approvals `ask` tool calls, destructive management changes and access requests wait for: the user decides each
 * in the web app when the harness cannot ask itself.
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
 * Execution state of a detached background call linked to an approval, once the user approves it: `running` while the
 * hub executes it, then `completed` or `failed`. `null` while pending, denied, expired, or not detached.
 */
export const CallExecutionStatus = Schema.Literals(["running", "completed", "failed"]);
export type CallExecutionStatus = typeof CallExecutionStatus.Type;

/**
 * The arguments of a call as the user is shown them: pretty JSON, values of secret-looking keys (`password`,
 * `apiKey`, `accessToken`, …) replaced, cut to a few kilobytes; `truncated` when something was cut.
 */
export const ArgumentsPreview = Schema.Struct({ text: Schema.String, truncated: Schema.Boolean });
export type ArgumentsPreview = typeof ArgumentsPreview.Type;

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
  /** Execution state of the background call linked to this approval, when one ran after approval. */
  callStatus: Schema.NullOr(CallExecutionStatus),
  /** What an approved one allowed. */
  grant: Schema.NullOr(GrantKind),
  createdAt: Schema.DateTimeUtcFromString,
  decidedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** Until when a pending one may be decided, or an approved call allows its retry. */
  expiresAt: Schema.DateTimeUtcFromString,
});
export type Approval = typeof Approval.Type;

/**
 * The user's answer: deny, or approve with a grant (`once` for a call and `session` for an access request when left
 * out); `hours` takes how many.
 */
export const Decision = Schema.Struct({
  approve: Schema.Boolean,
  grant: Schema.optionalKey(GrantKind),
  hours: Schema.optionalKey(GrantHours),
});
export type Decision = typeof Decision.Type;

export class ApprovalNotFound extends Schema.TaggedError<ApprovalNotFound>()(
  "ApprovalNotFound",
  { approvalId: Schema.String },
  { httpApiStatus: 404 },
) {}
