/**
 * Durable background tool calls: auto-backgrounding long-running or approval-held calls, explicit background starts,
 * session-scoped listing/status/waiting, Standard Webhooks HTTPS notifications (HMAC-SHA256) with SSRF protection,
 * and restart recovery.
 */
import type * as Approval from "@agx-hub/domain/Approval";
import * as Audit from "@agx-hub/domain/Audit";
import type * as Client from "@agx-hub/domain/Client";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Harness from "@agx-hub/domain/Harness";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as BackgroundCallStore from "./BackgroundCallStore.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";
import type * as McpContexts from "./McpContexts.ts";

export type Failure =
  | Database.DatabaseError
  | Schema.SchemaError
  | Encryption.EncryptionFailed
  | Encryption.OpenFailure;

/** Bounded exponential retry delays after a failed webhook delivery attempt (5 attempts total). */
export const webhookRetryDelays: ReadonlyArray<Duration.Duration> = [
  Duration.seconds(5),
  Duration.seconds(15),
  Duration.seconds(45),
  Duration.seconds(135),
];

/** How long a running background call's lease stays valid without a heartbeat. */
export const leaseDuration = Duration.seconds(30);

/** How often an instance renews leases while it has active running background calls. */
export const leaseRenewInterval = Duration.seconds(10);

/** Error recorded when a running background call is abandoned by a hub restart. */
export const restartErrorMessage = "The hub restarted while this call was running; it was not re-run.";

/** Error recorded when a pending-approval call expires without a decision. */
export const expiredErrorMessage = "The approval request expired without a decision.";

/** Error recorded when another call consumed the linked approval before the background worker ran. */
export const approvalUsedErrorMessage = "The approval was used by another call.";

/** Generic error recorded in `last_error` on transport failures to avoid leaking internal network details. */
export const webhookDeliveryFailedMessage = "Webhook delivery failed";

/** Default and maximum timeout for `hub_call_wait`, kept under common proxy timeouts. */
export const defaultWaitTimeoutSeconds = 240;
export const maxWaitTimeoutSeconds = 270;

/**
 * Optional hook run inside the lease renewal loop's idle check before exiting, letting tests synchronize with the
 * check-and-clear boundary deterministically. No-op in production.
 */
export const LeaseRenewIdleHook = Context.Reference<Effect.Effect<void>>(
  "@agx-hub/server/BackgroundCalls/LeaseRenewIdleHook",
  { defaultValue: () => Effect.void },
);

/**
 * Sealed execution payload kept for `pending_approval` calls so they survive restarts and execute once approved.
 */
export const DeferredPayload = Schema.TaggedUnion({
  Upstream: {
    args: McpSchema.ToolArguments,
    agent: Audit.Agent,
    servedId: Schema.String,
    label: Schema.String,
    policies: Schema.Array(Resource.McpServerPolicy),
  },
  Management: {
    args: McpSchema.ToolArguments,
    agent: Audit.Agent,
    headersContext: Selection.Context,
    headersSignals: Schema.Array(ContextSignal.ContextSignal),
    headersHarness: Schema.NullOr(Harness.HarnessName),
    headersHarnessDefinition: Schema.NullOr(Harness.HarnessName),
  },
  Access: {
    resourceName: Schema.String,
    resourceKind: Resource.ResourceKind,
    served: Schema.String,
    place: Rule.Conditions,
  },
});
export type DeferredPayload = typeof DeferredPayload.Type;

export const DetachedResult = Schema.Struct({
  status: Schema.Literals(["running", "pending_approval"]),
  call_id: BackgroundCallStore.CallId,
  server: Schema.String,
  tool: Schema.String,
  approval_url: Schema.optionalKey(Schema.String),
  next: Schema.String,
});
export type DetachedResult = typeof DetachedResult.Type;

export const WatchSummary = Schema.Struct({
  watch_id: BackgroundCallStore.WatchId,
  callback_url: Schema.String,
  status: BackgroundCallStore.DeliveryStatus,
  attempts: Schema.Int,
  last_status_code: Schema.NullOr(Schema.Int),
  last_error: Schema.NullOr(Schema.String),
  delivered_at: Schema.NullOr(Schema.String),
});
export type WatchSummary = typeof WatchSummary.Type;

export const CallSummary = Schema.Struct({
  call_id: BackgroundCallStore.CallId,
  server: Schema.String,
  tool: Schema.String,
  status: BackgroundCallStore.CallStatus,
  approval_url: Schema.optionalKey(Schema.String),
  started_at: Schema.String,
  settled_at: Schema.NullOr(Schema.String),
});
export type CallSummary = typeof CallSummary.Type;

export const CallDetail = Schema.Struct({
  call_id: BackgroundCallStore.CallId,
  server: Schema.String,
  tool: Schema.String,
  status: BackgroundCallStore.CallStatus,
  approval_url: Schema.optionalKey(Schema.String),
  started_at: Schema.String,
  settled_at: Schema.NullOr(Schema.String),
  result: Schema.optionalKey(McpSchema.CallToolResult),
  error: Schema.optionalKey(Schema.String),
  watches: Schema.optionalKey(Schema.Array(WatchSummary)),
});
export type CallDetail = typeof CallDetail.Type;

export const WebhookPayload = Schema.Struct({
  call_id: BackgroundCallStore.CallId,
  server: Schema.String,
  tool: Schema.String,
  status: BackgroundCallStore.SettledStatus,
  result: Schema.optionalKey(McpSchema.CallToolResult),
  error: Schema.optionalKey(Schema.String),
  truncated: Schema.optionalKey(Schema.Boolean),
  settled_at: Schema.String,
});
export type WebhookPayload = typeof WebhookPayload.Type;

export class CallNotFound extends Schema.TaggedError<CallNotFound>()("CallNotFound", {
  callId: Schema.String,
}) {
  override get message(): string {
    return `No background call ${this.callId} was found in this session`;
  }
}

export class CallLimitExceeded extends Schema.TaggedError<CallLimitExceeded>()("CallLimitExceeded", {
  message: Schema.String,
}) {}

export class CallAlreadySettled extends Schema.TaggedError<CallAlreadySettled>()("CallAlreadySettled", {
  callId: BackgroundCallStore.CallId,
}) {
  override get message(): string {
    return `Background call ${this.callId} already settled before awaiting approval`;
  }
}

/** Extracts a concise human-readable message from a Cause, falling back to `Cause.pretty`. */
export const causeSummary = (cause: Cause.Cause<unknown>): string => {
  const err = Cause.findErrorOption(cause);
  if (Option.isSome(err)) {
    const value = err.value;
    if (Predicate.isObject(value) && "message" in value) {
      const message = value["message"];
      if (Predicate.isString(message) && message !== "") {
        return message;
      }
    }
  }
  return Cause.pretty(cause);
};

export class InvalidWatch extends Schema.TaggedError<InvalidWatch>()("InvalidWatch", {
  message: Schema.String,
}) {}

export class InvalidWait extends Schema.TaggedError<InvalidWait>()("InvalidWait", {
  message: Schema.String,
}) {}

/** Session ownership of a background call. */
export interface Owner {
  readonly userId: Session.UserId;
  readonly contextId: McpContexts.ContextId;
}

/** Metadata of a tool call that may detach or start in the background; `contextKey` is ensured only on detach/start. */
export interface CallMeta {
  readonly organizationId: Session.OrganizationId | null;
  readonly userId: Session.UserId;
  readonly clientId: Client.ClientId;
  readonly contextKey: McpContexts.Key;
  readonly contextId?: McpContexts.ContextId | undefined;
  readonly kind: BackgroundCallStore.CallKind;
  readonly server: string;
  readonly resourceId: Resource.ResourceId | null;
  readonly connectionName: Resource.ConnectionName | null;
  readonly tool: string;
}

export interface PendingApprovalInput extends CallMeta {
  readonly approvalId: Approval.ApprovalId;
  readonly expiresAt: DateTime.Utc;
  readonly payload: DeferredPayload;
}

export interface WaitRequest {
  readonly owner: Owner;
  readonly callIds: ReadonlyArray<BackgroundCallStore.CallId>;
  readonly mode: "all" | "any" | "at_least";
  readonly count?: number | undefined;
  readonly failFast: boolean;
  readonly timeoutSeconds: number;
  readonly toolCall?: McpServer.ToolCall | undefined;
}

export interface WaitResult {
  readonly timed_out: boolean;
  readonly calls: ReadonlyArray<CallDetail>;
}

export interface WatchRegistered {
  readonly watch_id: BackgroundCallStore.WatchId;
  readonly call_id: BackgroundCallStore.CallId;
  readonly callback_url: string;
  readonly status: BackgroundCallStore.DeliveryStatus;
}

export class BackgroundCalls extends Context.Service<
  BackgroundCalls,
  {
    /** This server process's unique owner ID for running call leases. */
    readonly instanceId: string;
    /** Configured inline wait before auto-backgrounding (`ServerConfig.backgroundAfter`). */
    readonly backgroundAfter: Duration.Duration;
    /**
     * Runs a tool inline up to `maxWait`. Passes an attached `ToolCall` whose `progress`/`log` stop forwarding and
     * `canElicit` becomes `false` once detached. If the call finishes in time, returns the result or error directly;
     * if it still runs at `maxWait`, detaches it atomically into a durable `running` background call and returns a
     * non-error `DetachedResult`. If detaching fails (limit reached or DB error), keeps the call running attached and
     * returns its result inline instead of interrupting it. When `maxWait` is zero, runs inline without detaching.
     */
    readonly runInline: (
      meta: CallMeta,
      maxWait: Duration.Duration,
      toolCall: McpServer.ToolCall,
      execute: (activeCall: McpServer.ToolCall) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError>,
    ) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError | Schema.SchemaError>;
    /**
     * Coordinates an approval wait inside a `runInline`-wrapped tool: passes the remaining inline budget to `run` and
     * pauses outer `running` detachment while `run` owns the approval wait. `run` returns `[handedOff, value]`, where
     * `handedOff` is `true` if the tool is finishing with an approval outcome (elicitation or `pending_approval`).
     */
    readonly withApprovalWait: <A, E, R>(
      run: (remaining: Duration.Duration) => Effect.Effect<readonly [boolean, A], E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Starts a tool immediately in the background on the hub's long-lived scope and returns the `DetachedResult`.
     */
    readonly startRunning: (
      meta: CallMeta,
      execute: Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError>,
    ) => Effect.Effect<McpSchema.CallToolResult, CallLimitExceeded | Failure>;
    /**
     * Persists (or deduplicates) a `pending_approval` background call and returns the non-error `DetachedResult`.
     * If the linked approval was already decided before the upsert, immediately notifies the worker.
     */
    readonly registerPendingApproval: (
      input: PendingApprovalInput,
    ) => Effect.Effect<McpSchema.CallToolResult, CallLimitExceeded | CallAlreadySettled | Failure>;
    /** Formats a `DetachedResult` as an MCP tool result with structured content and short explanatory text. */
    readonly formatDetached: (
      status: "running" | "pending_approval",
      callId: BackgroundCallStore.CallId,
      server: string,
      tool: string,
      approvalUrl?: string,
    ) => Effect.Effect<McpSchema.CallToolResult, Schema.SchemaError>;
    /** Reads one owned call's status, outcome (if settled), and watches. */
    readonly status: (
      owner: Owner,
      callId: BackgroundCallStore.CallId,
    ) => Effect.Effect<CallDetail, CallNotFound | Failure>;
    /** Lists background calls owned by `owner`, newest first. */
    readonly list: (
      owner: Owner,
      options: {
        readonly statuses?: ReadonlyArray<BackgroundCallStore.CallStatus> | undefined;
        readonly limit: number;
      },
    ) => Effect.Effect<ReadonlyArray<CallSummary>, Failure>;
    /** Blocks until the wait condition holds for `request.callIds` or `timeoutSeconds` elapses. */
    readonly wait: (request: WaitRequest) => Effect.Effect<WaitResult, CallNotFound | InvalidWait | Failure>;
    /** Registers an HTTPS webhook for an owned call; triggers delivery immediately if already settled. */
    readonly watch: (
      owner: Owner,
      input: {
        readonly callId: BackgroundCallStore.CallId;
        readonly callbackUrl: string;
        readonly signingKey?: string | undefined;
      },
    ) => Effect.Effect<WatchRegistered, CallNotFound | InvalidWatch | Failure>;
    /** Runs a claimed deferred call on the long-lived scope, tracking its lease and settling its outcome. */
    readonly forkClaimedExecution: (
      callId: BackgroundCallStore.CallId,
      execute: Effect.Effect<McpSchema.CallToolResult, McpError.McpToolError>,
    ) => Effect.Effect<void>;
    /**
     * Settles a claimed `running` call as `failed` with bounded retries; if persistence still fails, records the real
     * cause so subsequent sweeps write it instead of misreporting a hub restart.
     */
    readonly failClaimed: (callId: BackgroundCallStore.CallId, errorMessage: string) => Effect.Effect<void>;
    /** Unseals a stored `DeferredPayload` for a pending-approval call. */
    readonly openPayload: (
      callId: BackgroundCallStore.CallId,
      sealed: Uint8Array,
    ) => Effect.Effect<DeferredPayload, Schema.SchemaError | Encryption.OpenFailure>;
    /** Settles a call, publishes `CallSettled`, and triggers webhook delivery. */
    readonly settle: (input: {
      readonly callId: BackgroundCallStore.CallId;
      readonly status: BackgroundCallStore.SettledStatus;
      readonly result?: McpSchema.CallToolResult | undefined;
      readonly error?: string | undefined;
    }) => Effect.Effect<boolean, Failure>;
    /** Expires overdue `pending_approval` calls, fails expired leases, and delivers due webhooks. */
    readonly sweepOnce: Effect.Effect<
      { readonly expired: number; readonly abandoned: number; readonly webhooksAttempted: number },
      Failure
    >;
  }
>()("@agx-hub/server/BackgroundCalls") {}
