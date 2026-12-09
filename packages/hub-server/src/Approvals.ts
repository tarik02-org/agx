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
 * (`awaitDecision`), up to `ServerConfig.approvalWait`, telling the client the link meanwhile (a log message, and
 * progress when it asked for that). Approved, it uses the approval up itself and runs; denied, it is refused; with no
 * decision in time it answers the link, and the approval still lets one identical retry through. The decision wakes
 * it through the `EventBus` (`ApprovalDecided`), whichever replica serves it; a slow poll covers a lost event.
 *
 * An approval keeps a preview of the call's arguments for the Approvals page (`preview`: secret-looking values
 * replaced, cut to `previewChars`), sealed with `Encryption` under `approval:<id>`, since arguments may hold secrets
 * all the same. The audit log keeps none (`AuditLog`).
 */
import * as Approval from "@agx-hub/domain/Approval";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Session from "@agx-hub/domain/Session";
import type * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Encryption from "./Encryption.ts";
import * as EventBus from "./EventBus.ts";
import * as RandomId from "./RandomId.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as McpContexts from "./McpContexts.ts";
import type * as AuditLog from "./AuditLog.ts";
import type * as Database from "./Database.ts";
import type * as MemberAccess from "./MemberAccess.ts";

type Failure = Database.Failure;

/** How long a request for approval waits for a decision. */
export const pendingMillis = 15 * 60 * 1000;
/** How long after approving the call may be retried. */
export const approvedMillis = 5 * 60 * 1000;
/** How long an access request waits for a decision: the user may only see it later, on the Approvals page. */
export const accessPendingMillis = 24 * 60 * 60 * 1000;

/**
 * How often a call waiting for a decision tells the client it still waits (progress), and reads the approval again in
 * case the event of its decision was lost.
 */
export const waitTickMillis = 10_000;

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
export const argumentsHash = (
  resourceId: Resource.ResourceId | null,
  tool: string,
  args: McpSchema.ToolArguments,
): Effect.Effect<string, Schema.SchemaError, Digest.Digest> =>
  Effect.gen(function* () {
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

const PreviewJson = Schema.fromJsonString(Approval.ArgumentsPreview);
const PlaceJson = Schema.fromJsonString(Rule.Conditions);
const approvalRecord = (id: string) => `approval:${id}`;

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
const decodeApprovalAnswer = (remember: boolean) =>
  Schema.decodeUnknownOption(
    remember
      ? Schema.Struct({ approve: Schema.Boolean, remember: Schema.optionalKey(Schema.Literals(["once", "session"])) })
      : Schema.Struct({ approve: Schema.Boolean }),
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
  /**
   * The session the call comes from, when the tool may be allowed for it (`Approval.GrantKind` `session`): its context
   * key, whether it is allowed already, and how to allow it.
   */
  readonly session?:
    | {
        readonly contextId: McpContexts.ContextId;
        readonly allowed: boolean;
        readonly allow: Effect.Effect<void>;
      }
    | undefined;
}

/** A wait in words: `5 minutes`, `90 seconds`. */
const durationInWords = (duration: Duration.Duration): string => {
  const seconds = Math.round(Duration.toSeconds(duration));
  const [count, unit] = seconds % 60 === 0 ? [seconds / 60, "minute"] : [seconds, "second"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

/**
 * Waits for the user's decision on a pending approval in the web app, telling the client meanwhile where to decide:
 * a log message once, and progress every `waitTickMillis` when the client asked for progress. `None` when no decision
 * came within `ServerConfig.approvalWait`. Interrupted when the client cancels the call or goes away; the approval
 * stays as it is, for a retry.
 */
export const waitForApproval = (
  approvals: Approvals["Service"],
  toolCall: McpServer.ToolCall,
  approvalId: Approval.ApprovalId,
  url: string,
): Effect.Effect<Option.Option<Settled>> =>
  Effect.gen(function* () {
    if (Duration.isZero(approvals.approvalWait)) {
      return Option.none();
    }
    const message = `Waiting for approval: ${url}`;
    const started = yield* Clock.currentTimeMillis;
    const total = Duration.toSeconds(approvals.approvalWait);
    yield* toolCall.log({ level: "notice", logger: "agx-hub", data: message });
    const tick = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      toolCall.progress({ progress: (now - started) / 1000, total, message }),
    );
    return yield* approvals
      .awaitDecision(approvalId, tick)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning("Could not wait for an approval", cause), Option.none<Settled>()),
        ),
      );
  });

/**
 * Asks the user to allow an `ask` call: through an elicitation when the harness answers one inline, else (or when
 * the elicitation was cancelled rather than declined: the client may not have shown it) through an approval in the
 * web app, which the call waits for (`waitForApproval`), and which lets one identical retry through when the call
 * gave up waiting. `None` lets the call run; `Some` is the elicitation to answer with. A refusal fails with the tool
 * error to answer.
 */
export const ask = (
  approvals: Approvals["Service"],
  request: Ask,
): Effect.Effect<Option.Option<McpServer.InputRequired>, McpError.McpToolError, never> =>
  Effect.gen(function* () {
    const { call, args, toolCall, finish, session } = request;
    const tool = call.tool;
    const refuse = (text: string) => Effect.fail(McpError.toolError(tool, text));
    if (session?.allowed === true) {
      return Option.none();
    }
    const remember = session !== undefined;
    const answer = toolCall.canElicit ? toolCall.elicited(approvalElicitation) : Option.none<McpServer.Elicited>();
    if (toolCall.canElicit && Option.isNone(answer)) {
      const shown =
        Object.keys(args).length === 0 ? null : yield* preview(args, messagePreviewChars).pipe(Effect.orDie);
      return Option.some(
        new McpServer.InputRequired({
          elicitations: {
            [approvalElicitation]: { message: request.question(shown), requestedSchema: approvalForm(remember) },
          },
        }),
      );
    }
    // A cancelled elicitation is no answer: the client may have dismissed it unseen, so the web app asks instead.
    if (Option.isSome(answer) && answer.value.action !== "cancel") {
      const { action, content } = answer.value;
      if (action === "decline") {
        yield* finish("denied");
        return yield* refuse(`The call of ${tool} was declined`);
      }
      const decided = decodeApprovalAnswer(remember)(content);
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
      return Option.none();
    }
    const check = yield* approvals.check(call, args, session?.contextId ?? null).pipe(Effect.orDie);
    if (Check.guards.Approved(check)) {
      return Option.none();
    }
    const url = request.approvalUrl(check.approvalId);
    const waited = yield* waitForApproval(approvals, toolCall, check.approvalId, url).pipe(
      Effect.onInterrupt(() => finish("cancelled")),
    );
    if (Option.isSome(waited)) {
      const decision = waited.value;
      if (decision.status === "denied") {
        yield* finish("denied");
        return yield* refuse(`The user denied the call of ${tool}`);
      }
      if (decision.status === "approved" && (yield* approvals.use(check.approvalId).pipe(Effect.orDie))) {
        return Option.none();
      }
    }
    yield* finish("approval_required");
    return yield* refuse(
      Option.match(waited, {
        onNone: () =>
          `${request.subject} needs your approval` +
          (Duration.isZero(approvals.approvalWait)
            ? ""
            : `, which did not come within ${durationInWords(approvals.approvalWait)}`) +
          `. Approve it at ${url}, then call it again with the same arguments within ${approvedMillis / 60_000} ` +
          `minutes.`,
        // Used by an identical call in between, or run out: this one does not run on it.
        onSome: () =>
          `${request.subject} was approved, but the approval was used up or ran out before this call could use ` +
          `it, so it did not run. Call it again to be asked again.`,
      }),
    );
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

const ApprovalRow = Schema.Struct({
  id: Approval.ApprovalId,
  kind: Approval.ApprovalKind,
  client_id: Client.ClientId,
  client_name: Schema.String,
  resource_id: Schema.NullOr(Resource.ResourceId),
  server_name: Schema.String,
  tool: Schema.String,
  sealed_arguments: Schema.NullOr(Schema.Uint8Array),
  status: Schema.Literals(["pending", "approved", "denied", "used"]),
  connection_name: Schema.NullOr(Resource.ConnectionName),
  reason: Schema.NullOr(Schema.String),
  place: Schema.NullOr(Rule.Conditions),
  context_id: Schema.NullOr(McpContexts.ContextId),
  granted: Schema.NullOr(Approval.GrantKind),
  created_at: Schema.DateTimeUtcFromDate,
  decided_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  expires_at: Schema.DateTimeUtcFromDate,
});
type ApprovalRow = typeof ApprovalRow.Type;

const StateRow = Schema.Struct({
  kind: Approval.ApprovalKind,
  status: Schema.Literals(["pending", "approved", "denied", "used"]),
  granted: Schema.NullOr(Approval.GrantKind),
  expires_at: Schema.DateTimeUtcFromDate,
});

const later = (from: DateTime.Utc, milliseconds: number) => DateTime.toDateUtc(DateTime.add(from, { milliseconds }));

const toApproval = (
  now: DateTime.Utc,
  row: ApprovalRow,
  args: Approval.ArgumentsPreview | null,
): Approval.Approval => ({
  id: row.id,
  kind: row.kind,
  client: { id: row.client_id, name: row.client_name },
  resourceId: row.resource_id,
  serverName: row.server_name,
  tool: row.tool,
  arguments: args,
  connection: row.connection_name,
  reason: row.reason,
  place: row.place,
  // An approved access request is done when decided; only a call's approval runs out unused.
  status:
    (row.status === "pending" || (row.status === "approved" && row.kind === "call")) &&
    DateTime.isLessThanOrEqualTo(row.expires_at, now)
      ? "expired"
      : row.status,
  grant: row.granted,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
  expiresAt: row.expires_at,
});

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
    /** How long a call waits for a decision (`ServerConfig.approvalWait`). */
    readonly approvalWait: Duration.Duration;
    /**
     * Waits until the approval is no longer pending, up to `approvalWait`; `None` when it still is by then. Runs `tick`
     * at the start and every `waitTickMillis` while it waits.
     */
    readonly awaitDecision: (
      approvalId: Approval.ApprovalId,
      tick: Effect.Effect<void>,
    ) => Effect.Effect<Option.Option<Settled>, Failure>;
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

export const make = Effect.fn("Approvals.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const encryption = yield* Encryption.Encryption;
  const events = yield* EventBus.EventBus;
  const { approvalWait } = yield* ServerConfig.ServerConfig;

  /** Seals a preview under its approval's ID. */
  const seal = (id: string, shown: Approval.ArgumentsPreview) =>
    Effect.flatMap(Schema.encodeEffect(PreviewJson)(shown), (json) =>
      encryption.encryptString(json, approvalRecord(id)).pipe(Effect.orDie),
    );

  /** The preview a row keeps; a ciphertext that does not open under its row's ID is a defect, as for credentials. */
  const unseal = (row: ApprovalRow) =>
    row.sealed_arguments === null
      ? Effect.succeed(null)
      : encryption
          .decryptString(row.sealed_arguments, approvalRecord(row.id))
          .pipe(Effect.orDie, Effect.flatMap(Schema.decodeUnknownEffect(PreviewJson)));

  const now = Effect.map(Clock.currentTimeMillis, (millis) => DateTime.toUtc(DateTime.makeUnsafe(millis)));

  const selectApprovals = sql`
    SELECT a.id, a.kind, a.client_id, m.name AS client_name, a.resource_id, coalesce(r.name, 'agx hub') AS server_name,
           a.tool, a.sealed_arguments, a.status, a.connection_name, a.reason, a.place, a.context_id, a.granted,
           a.created_at, a.decided_at, a.expires_at
    FROM approvals a
    JOIN clients m ON m.id = a.client_id
    LEFT JOIN resources r ON r.organization_id = a.organization_id AND r.id = a.resource_id
  `;

  const findApprovals = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, userId: Session.UserId }),
    Result: ApprovalRow,
    execute: ({ organizationId, userId }) => sql`
      ${selectApprovals}
      WHERE a.organization_id = ${organizationId} AND a.user_id = ${userId}
      ORDER BY a.created_at DESC
      LIMIT 100
    `,
  });

  const findApproval = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, approvalId: Schema.String }),
    Result: ApprovalRow,
    execute: ({ userId, approvalId }) => sql`${selectApprovals} WHERE a.user_id = ${userId} AND a.id = ${approvalId}`,
  });

  const check = Effect.fn("Approvals.check")(function* (
    call: AuditLog.Call & { readonly client: AuditLog.CallClient },
    args: McpSchema.ToolArguments,
    contextId: McpContexts.ContextId | null,
  ) {
    const at = yield* now;
    const current = DateTime.toDateUtc(at);
    const hash = yield* argumentsHash(call.resourceId, call.tool, args).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
    const used = yield* sql<{ id: string }>`
      UPDATE approvals SET status = 'used'
      WHERE id = (
        SELECT id FROM approvals a
        WHERE user_id = ${call.userId} AND client_id = ${call.client.id} AND organization_id = ${call.organizationId}
          AND resource_id IS NOT DISTINCT FROM ${call.resourceId} AND tool = ${call.tool} AND arguments_hash = ${hash}
          AND kind = 'call' AND status = 'approved' AND expires_at > ${current}
        ORDER BY decided_at DESC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `;
    const decode = Schema.decodeUnknownEffect(Approval.ApprovalId);
    const usedId = used[0]?.id;
    if (usedId !== undefined) {
      return Check.cases.Approved.make({ approvalId: yield* decode(usedId) });
    }
    const pending = yield* sql<{ id: string }>`
      SELECT id FROM approvals a
      WHERE user_id = ${call.userId} AND client_id = ${call.client.id} AND organization_id = ${call.organizationId}
        AND coalesce(resource_id, '') = coalesce(${call.resourceId}, '') AND tool = ${call.tool}
        AND arguments_hash = ${hash} AND kind = 'call' AND status = 'pending' AND expires_at > ${current}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const pendingId = pending[0]?.id;
    if (pendingId !== undefined) {
      return Check.cases.Pending.make({ approvalId: yield* decode(pendingId) });
    }
    const id = yield* RandomId.make("apv_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const sealed = yield* seal(id, yield* preview(args, previewChars));
    // One pending approval per call (`approvals_pending_call`): a concurrent check that wrote it first wins, and
    // an expired one is renewed. Its preview stays sealed under its own ID, so it keeps its arguments, the same ones.
    const inserted = yield* sql<{ id: string }>`
      INSERT INTO approvals
        (id, kind, organization_id, user_id, client_id, resource_id, tool, arguments_hash, sealed_arguments,
         status, context_id, created_at, expires_at)
      VALUES (${id}, 'call', ${call.organizationId}, ${call.userId}, ${call.client.id}, ${call.resourceId}, ${call.tool},
              ${hash}, ${sealed}, 'pending', ${contextId}, ${current}, ${later(at, pendingMillis)})
      ON CONFLICT (organization_id, user_id, client_id, resource_id, tool, arguments_hash)
        WHERE kind = 'call' AND status = 'pending'
      DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at,
                    context_id = excluded.context_id
      RETURNING id
    `;
    const insertedId = inserted[0]?.id;
    if (insertedId === undefined) {
      return yield* Effect.die("An approval insert answered no row");
    }
    return Check.cases.Pending.make({ approvalId: yield* decode(insertedId) });
  });

  const requestAccess = Effect.fn("Approvals.requestAccess")(function* (request: AccessRequest) {
    const at = yield* now;
    const current = DateTime.toDateUtc(at);
    const decode = Schema.decodeUnknownEffect(Approval.ApprovalId);
    const pending = yield* sql<{ id: string }>`
      SELECT id FROM approvals a
      WHERE user_id = ${request.userId} AND organization_id = ${request.organizationId} AND kind = 'access'
        AND context_id = ${request.contextId} AND resource_id = ${request.resourceId}
        AND connection_name = ${request.connection} AND status = 'pending' AND expires_at > ${current}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const pendingId = pending[0]?.id;
    if (pendingId !== undefined) {
      return yield* decode(pendingId);
    }
    const id = yield* RandomId.make("apv_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const place = yield* Schema.encodeEffect(PlaceJson)(request.place);
    // One pending request per session and resource (`approvals_pending_access`), as for calls in `check`.
    const inserted = yield* sql<{ id: string }>`
      INSERT INTO approvals
        (id, kind, organization_id, user_id, client_id, resource_id, connection_name, tool, arguments_hash, reason, place,
         status, context_id, created_at, expires_at)
      VALUES (${id}, 'access', ${request.organizationId}, ${request.userId}, ${request.clientId},
              ${request.resourceId}, ${request.connection}, '', '', ${request.reason}, ${place}::jsonb, 'pending',
              ${request.contextId}, ${current}, ${later(at, accessPendingMillis)})
      ON CONFLICT (organization_id, user_id, context_id, resource_id, connection_name)
        WHERE kind = 'access' AND status = 'pending'
      DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at, reason = excluded.reason,
                    place = excluded.place, client_id = excluded.client_id
      RETURNING id
    `;
    const insertedId = inserted[0]?.id;
    if (insertedId === undefined) {
      return yield* Effect.die("An access request insert answered no row");
    }
    return yield* decode(insertedId);
  });

  const shown = (at: DateTime.Utc) => (row: ApprovalRow) =>
    Effect.map(unseal(row), (args) => toApproval(at, row, args));

  const list = Effect.fn("Approvals.list")(function* (member: MemberAccess.Member) {
    const rows = yield* findApprovals({ organizationId: member.membership.id, userId: member.userId });
    return yield* Effect.forEach(rows, shown(yield* now));
  });

  const decide = Effect.fn("Approvals.decide")(function* (
    member: MemberAccess.Member,
    approvalId: Approval.ApprovalId,
    decision: Approval.Decision,
  ) {
    const at = yield* now;
    const found = yield* findApproval({ userId: member.userId, approvalId });
    if (Option.isNone(found)) {
      return yield* new Approval.ApprovalNotFound({ approvalId });
    }
    const row = found.value;
    const approval = toApproval(at, row, null);
    if (approval.status !== "pending") {
      return yield* new Session.InvalidRequest({ message: `This approval is ${approval.status} already` });
    }
    const grant = decision.approve ? (decision.grant ?? (row.kind === "call" ? "once" : "session")) : null;
    if (grant !== null) {
      const allowed = row.kind === "call" ? Approval.callGrants : Approval.accessGrants;
      if (!allowed.includes(grant)) {
        return yield* new Session.InvalidRequest({
          message:
            row.kind === "call"
              ? "An ask call is allowed once or for the session; allowing it for good means changing the server's policy"
              : "Access is granted for the session, for some hours or always",
        });
      }
      if (grant === "hours" && decision.hours === undefined) {
        return yield* new Session.InvalidRequest({ message: "Say for how many hours" });
      }
      if (grant === "session" && row.resource_id === null) {
        return yield* new Session.InvalidRequest({ message: "Changes to agx hub are allowed one at a time" });
      }
    }
    const status = grant === null ? "denied" : "approved";
    const expiresAt =
      grant !== null && row.kind === "call" ? later(at, approvedMillis) : DateTime.toDateUtc(approval.expiresAt);
    // Only the decision that finds it pending counts: another one in between would otherwise grant it twice.
    const changed = yield* sql<{ id: string }>`
      UPDATE approvals
      SET status = ${status}, granted = ${grant}, decided_at = ${DateTime.toDateUtc(at)}, expires_at = ${expiresAt}
      WHERE id = ${approvalId} AND status = 'pending'
      RETURNING id
    `;
    if (changed.length === 0) {
      return yield* new Session.InvalidRequest({ message: "This approval was decided already" });
    }
    const updated = yield* findApproval({ userId: member.userId, approvalId });
    if (Option.isNone(updated)) {
      return yield* new Approval.ApprovalNotFound({ approvalId });
    }
    const decided: Decided = {
      approval: yield* shown(at)(updated.value),
      contextId: row.context_id,
      hours: grant === "hours" ? (decision.hours ?? null) : null,
    };
    return decided;
  });

  const findState = SqlSchema.findOneOption({
    Request: Schema.Struct({ approvalId: Schema.String }),
    Result: StateRow,
    execute: ({ approvalId }) => sql`
      SELECT a.kind, a.status, a.granted, a.expires_at FROM approvals a WHERE a.id = ${approvalId}
    `,
  });

  /** Where an approval stands for a call waiting on it: `None` while it is pending and valid. */
  const settled = (approvalId: Approval.ApprovalId) =>
    Effect.gen(function* () {
      const found = yield* findState({ approvalId });
      if (Option.isNone(found)) {
        // Gone with what it belonged to (a deleted client, say): nothing to wait for.
        return Option.some<Settled>({ status: "expired", grant: null });
      }
      const row = found.value;
      const runOut = DateTime.isLessThanOrEqualTo(row.expires_at, yield* now);
      if (row.status === "pending") {
        return runOut ? Option.some<Settled>({ status: "expired", grant: null }) : Option.none();
      }
      const status = row.status === "approved" && row.kind === "call" && runOut ? "expired" : row.status;
      return Option.some<Settled>({ status, grant: row.granted });
    });

  const awaitDecision = Effect.fn("Approvals.awaitDecision")(function* (
    approvalId: Approval.ApprovalId,
    tick: Effect.Effect<void>,
  ) {
    // Subscribed before the first read, so a decision in between is heard.
    const subscription = yield* events.subscribe;
    const decided: Effect.Effect<void> = Effect.flatMap(PubSub.take(subscription), (event) =>
      EventBus.Event.guards.Resync(event) ||
      (EventBus.Event.guards.ApprovalDecided(event) && event.approvalId === approvalId)
        ? Effect.void
        : decided,
    );
    const next = Effect.raceFirst(decided, Effect.sleep(Duration.millis(waitTickMillis)));
    const loop: Effect.Effect<Settled, Failure> = Effect.flatMap(settled(approvalId), (state) =>
      Option.match(state, {
        onSome: Effect.succeed,
        onNone: () => tick.pipe(Effect.andThen(next), Effect.andThen(loop)),
      }),
    );
    return yield* Effect.timeoutOption(loop, approvalWait);
  }, Effect.scoped);

  const use = Effect.fn("Approvals.use")(function* (approvalId: Approval.ApprovalId) {
    const used = yield* sql<{ id: string }>`
      UPDATE approvals SET status = 'used'
      WHERE id = ${approvalId} AND kind = 'call' AND status = 'approved' AND expires_at > ${DateTime.toDateUtc(yield* now)}
      RETURNING id
    `;
    return used.length > 0;
  });

  return Approvals.of({
    check,
    requestAccess,
    list,
    decide,
    approvalWait,
    awaitDecision,
    use,
  });
});

export const layer: Layer.Layer<
  Approvals,
  never,
  SqlClient.SqlClient | Encryption.Encryption | EventBus.EventBus | ServerConfig.ServerConfig
> = Layer.effect(Approvals, make()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(Digest.layerWebCrypto),
);
