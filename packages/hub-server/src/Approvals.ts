/**
 * The approvals (`approvals`) `ask` tool calls and access requests wait for when the harness cannot ask the user
 * itself.
 *
 * An approval is for one exact call: the same user and client calling the same server and tool with the same
 * arguments, which `argumentsHash` stands for. A call finds an approved, unused approval of its hash within its window
 * and uses it up, or else waits on a pending one of its hash (made on first need); a retry with other arguments asks
 * anew. So approving lets exactly one identical retry through.
 *
 * A call does not leave it to a retry when it need not: it keeps its request open and waits for the decision
 * (`awaitDecision`), up to `ServerConfig.backgroundAfter`, telling the client the link meanwhile (a log message, and
 * progress when it asked for that). Approved, it uses the approval up itself and runs; denied, it is refused; with no
 * decision in time it answers the link, and the approval still lets one identical retry through. The decision wakes
 * it through the `EventBus` (`ApprovalDecided`), whichever replica serves it; a slow poll covers a lost event.
 *
 * An approval keeps a preview of the call's arguments for the Approvals page (`preview`: secret-looking values
 * replaced, cut to `previewChars`), sealed with `Encryption` under `approval:<id>`, since arguments may hold secrets
 * all the same. The audit log keeps none (`AuditLog`).
 */
import * as Approval from "@agx-hub/domain/Approval";
import type * as Client from "@agx-hub/domain/Client";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as ApprovalStore from "./ApprovalStore.ts";
import type * as McpContexts from "./McpContexts.ts";
import type * as AuditLog from "./AuditLog.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";
import type * as MemberAccess from "./MemberAccess.ts";

export type Failure =
  | Database.DatabaseError
  | Schema.SchemaError
  | Encryption.EncryptionFailed
  | Encryption.OpenFailure;
/** How long after approving the call may be retried. */
export const approvedMillis = 5 * 60 * 1000;

/** The longest arguments preview an approval keeps, in characters (code points). */
export const previewChars = 4000;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json, { space: 2 }));

const isJsonArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value);
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

/**
 * A JSON value as canonical text: object keys sorted (by UTF-16 code units, as RFC 8785 orders them) at every depth, no
 * whitespace. Hand-rolled because `JSON.stringify` keeps insertion order, and puts integer-like keys first whatever
 * the order; only strings, numbers, booleans and `null` go through Effect's JSON encoding.
 */
export const canonicalJson = (value: Schema.Json): Effect.Effect<string, Schema.SchemaError> => {
  if (isJsonArray(value)) {
    return Effect.map(Effect.forEach(value, canonicalJson), (items) => `[${items.join(",")}]`);
  }
  if (!isJsonObject(value)) {
    return encodeJson(value);
  }
  const members = Object.entries(value).sort(Order.mapInput(Order.String, ([key]) => key));
  return Effect.map(
    Effect.forEach(members, ([key, item]) =>
      Effect.zipWith(encodeJson(key), canonicalJson(item), (name, text) => `${name}:${text}`),
    ),
    (texts) => `{${texts.join(",")}}`,
  );
};

/** The hex SHA-256 of the canonical JSON of `{ server, tool, arguments }`: what an approval is for. */
export const argumentsHash = Effect.fn("Approvals.argumentsHash")(function* (
  resourceId: Resource.ResourceId | null,
  tool: string,
  args: McpSchema.ToolArguments,
): Effect.fn.Return<string, Schema.SchemaError, Digest.Digest> {
  const digest = yield* Digest.Digest;
  const text = yield* canonicalJson({ server: resourceId, tool, arguments: args });
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
});

/**
 * Keys whose values a preview hides, compared without case and separators: a key hides when it ends in one of them
 * (`password`, `clientSecret`, `x-api-key`, `accessToken`; not `max_tokens`).
 */
const secretKeySuffixes = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "apikey",
  "authorization",
  "cookie",
  "credential",
  "credentials",
  "privatekey",
];

/** Whether a preview hides the value under `key`. */
export const isSecretKey = (key: string): boolean => {
  const normalized = key.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  return secretKeySuffixes.some((suffix) => normalized.endsWith(suffix));
};

export const redacted = "[redacted]";

const redact = (value: Schema.Json): Schema.Json => {
  if (isJsonArray(value)) {
    return value.map(redact);
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, isSecretKey(key) ? redacted : redact(item)]),
    );
  }
  return value;
};

/** Arguments as the user is shown them: pretty JSON, secret-looking values hidden, cut to `maxChars` code points. */
export const preview = (
  args: McpSchema.ToolArguments,
  maxChars: number,
): Effect.Effect<Approval.ArgumentsPreview, Schema.SchemaError> =>
  Effect.map(encodePrettyJson(redact(args)), (text) => {
    const chars = Array.from(text);
    return chars.length <= maxChars
      ? { text, truncated: false }
      : { text: `${chars.slice(0, maxChars).join("")}\n…`, truncated: true };
  });

const approvalElicitation = "approve";
/** The form an `ask` call's elicitation requests: one required boolean, and for how long when it may be remembered. */
const approveField = { type: "boolean", title: "Allow this call", default: false };
const rememberField = {
  type: "string",
  title: "Allow",
  enum: ["once", "session"],
  enumNames: ["This call only", "This tool for the rest of this session"],
  default: "once",
};
const approvalForm = (remember: boolean): McpSchema.JsonSchemaObject => ({
  type: "object",
  properties: remember ? { approve: approveField, remember: rememberField } : { approve: approveField },
  required: ["approve"],
});
/**
 * An accepted answer must fit `approvalForm` exactly. MCP has accepted content conform to the requested schema, so a
 * missing or mistyped `approve` is no answer; extra keys are refused too rather than ignored: an answer with fields
 * the form lacks came from a different form than the one shown, and an approval is not a guess.
 */
const decodeApprovalAnswer = Schema.decodeUnknownOption(Schema.Struct({ approve: Schema.Boolean }), {
  onExcessProperty: "error",
});
const decodeRememberedApprovalAnswer = Schema.decodeUnknownOption(
  Schema.Struct({ approve: Schema.Boolean, remember: Schema.optionalKey(Schema.Literals(["once", "session"])) }),
  { onExcessProperty: "error" },
);
/** The longest arguments preview an elicitation's message carries, in characters. */
export const messagePreviewChars = 1000;

/** One `ask` call to let through only once the user allows it. */
export interface Ask {
  readonly call: AuditLog.Call & { readonly client: AuditLog.CallClient };
  readonly args: McpSchema.ToolArguments;
  readonly toolCall: McpServer.ToolCall;
  /** The question an elicitation shows, with a preview of the arguments (`null`: there are none). */
  readonly question: (args: Approval.ArgumentsPreview | null) => string;
  /** What needs approval, for the refusal that links to the Approvals page: `The tool echo of GitHub`. */
  readonly subject: string;
  /** The Approvals page of one approval. */
  readonly approvalUrl: (approvalId: Approval.ApprovalId) => string;
  /** Records how the call ended when it ends here (`denied`, `approval_required`). */
  readonly finish: (outcome: Audit.Outcome) => Effect.Effect<void>;
  /** How long to wait inline for a web-app decision; defaults to `approvals.backgroundAfter`. */
  readonly maxWait?: Duration.Duration | undefined;
  /**
   * The session the call comes from, when the tool may be allowed for it (`Approval.GrantKind` `session`): its context
   * key, whether it is allowed already, and how to allow it.
   */
  readonly session?:
    | {
        /** Lazily ensures the session's `mcp_contexts` row only when a web-app approval is actually needed. */
        readonly ensureContextId: Effect.Effect<McpContexts.ContextId, Database.DatabaseError>;
        readonly allowed: boolean;
        readonly allow: Effect.Effect<void>;
      }
    | undefined;
}

/** What `Approvals.ask` decided: run now, ask the client inline, or detach as a pending background call. */
export type AskOutcome = Data.TaggedEnum<{
  Proceed: Record<never, never>;
  InputRequired: { readonly input: McpServer.InputRequired };
  PendingApproval: {
    readonly approvalId: Approval.ApprovalId;
    readonly url: string;
    readonly expiresAt: DateTime.Utc;
  };
}>;
export const AskOutcome = Data.taggedEnum<AskOutcome>();

/**
 * Waits for the user's decision on a pending approval in the web app, telling the client meanwhile where to decide:
 * a log message once, and progress every `waitTickMillis` when the client asked for progress. `None` when no decision
 * came within `maxWait` (default `ServerConfig.backgroundAfter`). Interrupted when the client cancels the call or goes
 * away; the approval stays as it is.
 */
export const waitForApproval = Effect.fn("Approvals.waitForApproval")(function* (
  approvals: Approvals["Service"],
  toolCall: McpServer.ToolCall,
  approvalId: Approval.ApprovalId,
  url: string,
  maxWait: Duration.Duration = approvals.backgroundAfter,
): Effect.fn.Return<Option.Option<Settled>> {
  if (Duration.isZero(maxWait)) {
    return Option.none();
  }
  const message = `Waiting for approval: ${url}`;
  const started = yield* Clock.currentTimeMillis;
  const total = Duration.toSeconds(maxWait);
  yield* toolCall.log({ level: "notice", logger: "agx-hub", data: message });
  const tick = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    toolCall.progress({ progress: (now - started) / 1000, total, message }),
  );
  return yield* approvals
    .awaitDecision(approvalId, tick, maxWait)
    .pipe(
      Effect.catchCause((cause) =>
        Effect.as(Effect.logWarning("Could not wait for an approval", cause), Option.none<Settled>()),
      ),
    );
});

/**
 * Asks the user to allow an `ask` call: through an elicitation when the harness answers one inline, else (or when
 * the elicitation was cancelled rather than declined: the client may not have shown it) through an approval in the
 * web app, which the call waits for (`waitForApproval`). When no decision arrives in time, it answers
 * `PendingApproval` so the caller can detach it as a durable background call.
 */
export const ask = Effect.fn("Approvals.ask")(function* (
  approvals: Approvals["Service"],
  request: Ask,
): Effect.fn.Return<AskOutcome, McpError.McpToolError | Failure> {
  const { call, args, toolCall, finish, session } = request;
  const tool = call.tool;
  const refuse = (text: string) => Effect.fail(McpError.toolError(tool, text));
  if (session?.allowed === true) {
    return AskOutcome.Proceed();
  }
  const remember = session !== undefined;
  const answer = toolCall.canElicit ? toolCall.elicited(approvalElicitation) : Option.none<McpServer.Elicited>();
  if (toolCall.canElicit && Option.isNone(answer)) {
    const shown = Object.keys(args).length === 0 ? null : yield* preview(args, messagePreviewChars);
    return AskOutcome.InputRequired({
      input: new McpServer.InputRequired({
        elicitations: {
          [approvalElicitation]: { message: request.question(shown), requestedSchema: approvalForm(remember) },
        },
      }),
    });
  }
  // A cancelled elicitation is no answer: the client may have dismissed it unseen, so the web app asks instead.
  if (Option.isSome(answer) && answer.value.action !== "cancel") {
    const { action, content } = answer.value;
    if (action === "decline") {
      yield* finish("denied");
      return yield* refuse(`The call of ${tool} was declined`);
    }
    const decided = remember ? decodeRememberedApprovalAnswer(content) : decodeApprovalAnswer(content);
    if (Option.isNone(decided)) {
      yield* finish("denied");
      return yield* refuse(
        `The answer to agx hub's approval request for ${tool} does not fit the form it asked for ` +
          `(only a boolean "approve"), so the call was not run. Call it again to be asked again.`,
      );
    }
    if (!decided.value.approve) {
      yield* finish("denied");
      return yield* refuse(`The call of ${tool} was declined`);
    }
    if (session !== undefined && "remember" in decided.value && decided.value.remember === "session") {
      yield* session.allow;
    }
    return AskOutcome.Proceed();
  }
  const contextId = session === undefined ? null : yield* session.ensureContextId;
  const check = yield* approvals.check(call, args, contextId);
  if (Check.guards.Approved(check)) {
    return AskOutcome.Proceed();
  }
  const url = request.approvalUrl(check.approvalId);
  const waited = yield* waitForApproval(approvals, toolCall, check.approvalId, url, request.maxWait).pipe(
    Effect.onInterrupt(() => finish("cancelled")),
  );
  if (Option.isSome(waited)) {
    const decision = waited.value;
    if (decision.status === "denied") {
      yield* finish("denied");
      return yield* refuse(`The user denied the call of ${tool}`);
    }
    if (decision.status === "approved" && (yield* approvals.use(check.approvalId))) {
      return AskOutcome.Proceed();
    }
    yield* finish("approval_required");
    return yield* refuse(
      `${request.subject} was approved, but the approval was used up or ran out before this call could use ` +
        `it, so it did not run. Call it again to be asked again.`,
    );
  }
  const state = yield* approvals.findState(check.approvalId);
  const fallbackExpiry = DateTime.add(DateTime.toUtc(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)), {
    minutes: 15,
  });
  const expiresAt = Option.match(state, { onNone: () => fallbackExpiry, onSome: (row) => row.expiresAt });
  yield* finish("approval_required");
  return AskOutcome.PendingApproval({ approvalId: check.approvalId, url, expiresAt });
});

/** How the user decided an approval a call waited for. */
export interface Settled {
  /** `used`: an identical call used it up; `expired`: it ran out before it was decided or used. */
  readonly status: "approved" | "denied" | "used" | "expired";
  readonly grant: Approval.GrantKind | null;
}

/** What an `ask` call may do: run (an approval was used up), or wait for the pending approval. */
export const Check = Schema.TaggedUnion({
  Approved: { approvalId: Approval.ApprovalId },
  Pending: { approvalId: Approval.ApprovalId },
});
export type Check = typeof Check.Type;

export class Approvals extends Context.Service<
  Approvals,
  {
    /**
     * Uses up an approval of this exact call (same arguments), or answers the pending one it waits for (asking for it
     * on first need).
     */
    readonly check: (
      call: AuditLog.Call & { readonly client: AuditLog.CallClient },
      args: McpSchema.ToolArguments,
      contextId: McpContexts.ContextId | null,
    ) => Effect.Effect<Check, Failure>;
    /** The pending access request of this session for this resource, asking for it on first need. */
    readonly requestAccess: (request: AccessRequest) => Effect.Effect<Approval.ApprovalId, Failure>;
    /** The user's approvals, newest first. */
    readonly list: (member: MemberAccess.Member) => Effect.Effect<ReadonlyArray<Approval.Approval>, Failure>;
    /**
     * Records the user's decision on a pending approval. It grants nothing itself: `AccessGrants.decide` applies what
     * was granted (a session grant, a rule).
     */
    readonly decide: (
      member: MemberAccess.Member,
      approvalId: Approval.ApprovalId,
      decision: Approval.Decision,
    ) => Effect.Effect<Decided, Approval.ApprovalNotFound | Session.InvalidRequest | Failure>;
    /** How long a call waits inline before detaching (`ServerConfig.backgroundAfter`). */
    readonly backgroundAfter: Duration.Duration;
    /**
     * Waits until the approval is no longer pending, up to `maxWait` (default `backgroundAfter`); `None` when it still
     * is by then. Runs `tick` at the start and every `waitTickMillis` while it waits.
     */
    readonly awaitDecision: (
      approvalId: Approval.ApprovalId,
      tick: Effect.Effect<void>,
      maxWait?: Duration.Duration,
    ) => Effect.Effect<Option.Option<Settled>, Failure>;
    /** Current stored state and expiry of an approval, if it exists. */
    readonly findState: (approvalId: Approval.ApprovalId) => Effect.Effect<Option.Option<ApprovalStore.State>, Failure>;
    /** Uses up this approved call's approval while it is valid; `false` when it is not (used already, run out). */
    readonly use: (approvalId: Approval.ApprovalId) => Effect.Effect<boolean, Failure>;
  }
>()("@agx-hub/server/Approvals") {}

/** A session asking the user to turn on a resource that is on request for it. */
export interface AccessRequest {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly clientId: Client.ClientId;
  readonly resourceId: Resource.ResourceId;
  readonly connection: Resource.ConnectionName;
  readonly reason: string;
  /** Where `hours` and `always` grants turn it on. */
  readonly place: Rule.Conditions;
  readonly contextId: McpContexts.ContextId;
}

/** A decision as recorded, with what applying its grant needs. */
export interface Decided {
  readonly approval: Approval.Approval;
  /** The session that asked; `null` for a change to agx hub, which no session grant covers. */
  readonly contextId: McpContexts.ContextId | null;
  /** How many hours an `hours` grant lasts. */
  readonly hours: number | null;
}
