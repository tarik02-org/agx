import type * as Approval from "@agx-hub/domain/Approval";
import type * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as CryptoError from "effect/crypto/CryptoError";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import type * as Types from "effect/Types";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Approvals from "./Approvals.ts";
import * as AuthConfig from "./AuthConfig.ts";
import * as BackgroundCallStore from "./BackgroundCallStore.ts";
import * as Encryption from "./Encryption.ts";
import * as EventBus from "./EventBus.ts";
import * as McpContexts from "./McpContexts.ts";
import * as NetworkGuard from "./NetworkGuard.ts";
import * as RandomId from "./RandomId.ts";
import * as ServerConfig from "./ServerConfig.ts";
import {
  BackgroundCalls,
  CallAlreadySettled,
  CallLimitExceeded,
  CallNotFound,
  DeferredPayload,
  DetachedResult,
  InvalidWait,
  InvalidWatch,
  LeaseRenewIdleHook,
  WebhookPayload,
  causeSummary,
  expiredErrorMessage,
  leaseDuration,
  leaseRenewInterval,
  maxWaitTimeoutSeconds,
  restartErrorMessage,
  webhookDeliveryFailedMessage,
  webhookRetryDelays,
} from "./BackgroundCalls.ts";
import type {
  CallDetail,
  CallMeta,
  CallSummary,
  Failure,
  Owner,
  PendingApprovalInput,
  WaitRequest,
  WaitResult,
  WatchRegistered,
  WatchSummary,
} from "./BackgroundCalls.ts";

const waitTickMillis = 10_000;
const webhookTimeout = Duration.seconds(15);
const webhookClaimLease = Duration.seconds(30);
const settleRetrySchedule = Schedule.exponential(Duration.millis(200));
const settleRetryTimes = 4;

const encodeDetached = Schema.encodeEffect(DetachedResult);
const PayloadJson = Schema.fromJsonString(DeferredPayload);
const encodePayloadJson = Schema.encodeEffect(PayloadJson);
const decodePayloadJson = Schema.decodeUnknownEffect(PayloadJson);
const ResultJson = Schema.fromJsonString(McpSchema.CallToolResult);
const encodeResultJson = Schema.encodeEffect(ResultJson);
const decodeResultJson = Schema.decodeUnknownEffect(ResultJson);
const encodeWebhookJson = Schema.encodeEffect(Schema.fromJsonString(WebhookPayload));

const payloadRecord = (id: BackgroundCallStore.CallId) => `background_call_payload:${id}`;
const resultRecord = (id: BackgroundCallStore.CallId) => `background_call_result:${id}`;
const watchSecretRecord = (id: BackgroundCallStore.WatchId) => `background_call_watch:${id}`;

const utf8Encoder = new TextEncoder();
const utf8Length = (value: string): number => utf8Encoder.encode(value).byteLength;

const sliceAtCodeUnits = (text: string, count: number): string => {
  let end = Math.min(text.length, Math.max(0, count));
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    // Avoid splitting a UTF-16 surrogate pair.
    if (code >= 0xd8_00 && code <= 0xdb_ff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
};

const isInputRequired = (answer: McpServer.ToolAnswer): answer is McpServer.InputRequired =>
  Predicate.isTagged(answer, "InputRequired");

const textBlocksOf = (content: ReadonlyArray<McpSchema.ContentBlock>): string =>
  content
    .flatMap((block) => (block.type === "text" && Predicate.isString(block["text"]) ? [block["text"]] : []))
    .join("\n");

const errorTextOf = (error: McpError.McpToolError): string => {
  const parts = textBlocksOf(error.content);
  return parts.length > 0 ? parts : error.message;
};

const resultErrorText = (result: McpSchema.CallToolResult): string => {
  const parts = textBlocksOf(result.content);
  return parts.length > 0 ? parts : "Tool returned an error result";
};

const buildTruncatedToolResult = (
  preview: string,
  marker: string,
  isError: boolean | undefined,
): McpSchema.CallToolResult => {
  const text = preview.length === 0 ? marker.trimStart() : `${preview}${marker}`;
  const base: Types.Mutable<McpSchema.CallToolResult> = { content: [McpSchema.text(text)] };
  if (isError === true) {
    base.isError = true;
  }
  return base;
};

const truncateEncoded = Effect.fn("BackgroundCalls.truncateEncoded")(function* (
  source: string,
  maxBytes: number,
  encodeCandidate: (prefix: string) => Effect.Effect<string, Schema.SchemaError>,
): Effect.fn.Return<string, Schema.SchemaError> {
  const emptyEncoded = yield* encodeCandidate("");
  if (utf8Length(emptyEncoded) > maxBytes) {
    return emptyEncoded;
  }
  let lo = 0;
  let hi = source.length;
  let best = emptyEncoded;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const encoded = yield* encodeCandidate(sliceAtCodeUnits(source, mid));
    if (utf8Length(encoded) <= maxBytes) {
      lo = mid;
      best = encoded;
    } else {
      hi = mid - 1;
    }
  }
  return best;
});

const encodeBoundedResult = Effect.fn("BackgroundCalls.encodeBoundedResult")(function* (
  result: McpSchema.CallToolResult,
  maxBytes: number,
): Effect.fn.Return<string, Schema.SchemaError> {
  const full = yield* encodeResultJson(result);
  if (utf8Length(full) <= maxBytes) {
    return full;
  }
  const source = textBlocksOf(result.content) || full;
  const marker = `\n\n[Truncated: tool result exceeded ${maxBytes} bytes]`;
  return yield* truncateEncoded(source, maxBytes, (prefix) =>
    encodeResultJson(buildTruncatedToolResult(prefix, marker, result.isError)),
  );
});

const encodeBoundedWebhook = Effect.fn("BackgroundCalls.encodeBoundedWebhook")(function* (
  payload: WebhookPayload,
  maxBytes: number,
): Effect.fn.Return<string, Schema.SchemaError> {
  const full = yield* encodeWebhookJson(payload);
  if (utf8Length(full) <= maxBytes) {
    return full;
  }
  const base: Types.Mutable<WebhookPayload> = {
    call_id: payload.call_id,
    server: payload.server,
    tool: payload.tool,
    status: payload.status,
    truncated: true,
    settled_at: payload.settled_at,
  };
  const errorMarker = " [Truncated]";
  if (payload.error !== undefined) {
    const withFullError: WebhookPayload = { ...base, error: payload.error };
    if (utf8Length(yield* encodeWebhookJson(withFullError)) <= maxBytes) {
      base.error = payload.error;
    } else {
      const errorBudget = Math.max(256, maxBytes - utf8Length(yield* encodeWebhookJson(base)));
      const trimmedError = yield* truncateEncoded(payload.error, errorBudget, (prefix) =>
        encodeWebhookJson({ ...base, error: `${prefix}${errorMarker}` }),
      );
      if (utf8Length(trimmedError) <= maxBytes && payload.result === undefined) {
        return trimmedError;
      }
      base.error = `${sliceAtCodeUnits(payload.error, Math.min(payload.error.length, 200))}${errorMarker}`;
    }
  }
  if (payload.result !== undefined) {
    const resultMarker = `\n\n[Truncated: webhook payload exceeded ${maxBytes} bytes; call hub_call_status for the full outcome]`;
    const minimalWithResult = yield* encodeWebhookJson({
      ...base,
      result: buildTruncatedToolResult("", resultMarker, payload.result.isError),
    });
    if (utf8Length(minimalWithResult) <= maxBytes) {
      const source = textBlocksOf(payload.result.content) || (yield* encodeResultJson(payload.result));
      return yield* truncateEncoded(source, maxBytes, (prefix) =>
        encodeWebhookJson({
          ...base,
          result: buildTruncatedToolResult(prefix, resultMarker, payload.result?.isError),
        }),
      );
    }
  }
  return yield* encodeWebhookJson(base);
});

type InlineState = Data.TaggedEnum<{
  Inline: Record<never, never>;
  Finished: { readonly exit: Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError> };
  Detached: { readonly callId: BackgroundCallStore.CallId };
  PendingApproval: { readonly callId: BackgroundCallStore.CallId };
  Cancelled: Record<never, never>;
}>;
const InlineState = Data.taggedEnum<InlineState>();

interface InlineBudgetState {
  readonly deadlineMillis: number;
  readonly activeApproval: Ref.Ref<Option.Option<Deferred.Deferred<boolean>>>;
  readonly state: SynchronizedRef.SynchronizedRef<InlineState>;
}

const InlineBudget = Context.Reference<Option.Option<InlineBudgetState>>(
  "@agx-hub/server/BackgroundCalls/InlineBudget",
  { defaultValue: () => Option.none() },
);

interface LeaseState {
  readonly active: ReadonlySet<BackgroundCallStore.CallId>;
  readonly fiber: Option.Option<Fiber.Fiber<void, never>>;
}

const parseUrl = (raw: string): Effect.Effect<URL, InvalidWatch> =>
  Effect.try({
    try: () => new URL(raw),
    catch: () => new InvalidWatch({ message: `Invalid callback_url: ${raw}` }),
  });

const signingKeyPrefix = "whsec_";
const invalidSigningKeyMessage = "signing_key must be a Standard Webhooks key (whsec_<base64> or base64)";

const decodeSigningKey = (raw: string): Effect.Effect<Uint8Array, InvalidWatch> => {
  const encoded = raw.startsWith(signingKeyPrefix) ? raw.slice(signingKeyPrefix.length) : raw;
  if (encoded.length === 0 || /[\r\n]/.test(encoded)) {
    return Effect.fail(new InvalidWatch({ message: invalidSigningKeyMessage }));
  }
  const decoded = Base64.decode(encoded);
  if (Result.isFailure(decoded) || decoded.success.byteLength === 0) {
    return Effect.fail(new InvalidWatch({ message: invalidSigningKeyMessage }));
  }
  return Effect.succeed(decoded.success);
};

const failedStatuses = new Set<BackgroundCallStore.CallStatus>(["failed", "denied", "expired"]);

const toWatchSummary = (watch: BackgroundCallStore.StoredWatch): WatchSummary => ({
  watch_id: watch.id,
  callback_url: watch.callbackUrl,
  status: watch.deliveryStatus,
  attempts: watch.attempts,
  last_status_code: watch.lastStatusCode,
  last_error: watch.lastError,
  delivered_at: watch.deliveredAt === null ? null : DateTime.formatIso(watch.deliveredAt),
});

const sleepDuration = (calls: ReadonlyArray<BackgroundCallStore.StoredCall>) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    let millis = waitTickMillis;
    for (const call of calls) {
      if (call.status === "pending_approval" && call.expiresAt !== null) {
        millis = Math.min(millis, Math.max(0, DateTime.toEpochMillis(call.expiresAt) - now));
      }
    }
    return Duration.millis(millis);
  });

export const makeBackgroundCalls = Effect.fn("makeBackgroundCalls")(function* () {
  const store = yield* BackgroundCallStore.BackgroundCallStore;
  const approvals = yield* Approvals.Approvals;
  const contexts = yield* McpContexts.McpContexts;
  const encryption = yield* Encryption.Encryption;
  const events = yield* EventBus.EventBus;
  const networkGuard = yield* NetworkGuard.NetworkGuard;
  const authConfig = yield* AuthConfig.AuthConfig;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const mac = yield* Mac.Mac;
  const serviceScope = yield* Scope.Scope;

  const {
    backgroundAfter,
    backgroundMaxConcurrentPerSession,
    backgroundMaxConcurrentPerUser,
    backgroundMaxResultBytes,
    backgroundMaxWebhookBytes,
    backgroundMaxWatchesPerCall,
  } = config;

  const instanceId = yield* RandomId.make("cal_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
  const origin = authConfig.publicUrl.origin;

  // Undici client pinning DNS resolution at connect time under strict public-only rules + HTTPS on every redirect hop.
  const webhookClient = yield* networkGuard.makePublicClient({ httpsOnly: true });

  const nowUtc = Effect.map(Clock.currentTimeMillis, (millis) => DateTime.toUtc(DateTime.makeUnsafe(millis)));
  const nowDate = Effect.map(nowUtc, DateTime.toDateUtc);
  const laterDate = (duration: Duration.Duration) =>
    Effect.map(nowUtc, (at) => DateTime.toDateUtc(DateTime.addDuration(at, duration)));

  const approvalUrlOf = (approvalId: Approval.ApprovalId | null): string | undefined =>
    approvalId === null ? undefined : `${origin}/approvals?id=${approvalId}`;

  const leases = yield* SynchronizedRef.make<LeaseState>({ active: new Set(), fiber: Option.none() });
  const expiryTimers = yield* Ref.make<ReadonlySet<BackgroundCallStore.CallId>>(new Set());
  const failedSettles = yield* Ref.make(new Map<BackgroundCallStore.CallId, string>());
  const onIdleLeaseCheck = yield* LeaseRenewIdleHook;

  // Graceful shutdown: fail any `running` calls owned by this process so a restart never leaves them stuck running.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const failed = yield* store
        .failOwnedRunning({
          ownerInstanceId: instanceId,
          settledAt: yield* nowDate,
          errorMessage: restartErrorMessage,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.as(Effect.logWarning("Could not fail running background calls on shutdown", cause), []),
          ),
        );
      for (const callId of failed) {
        yield* events.publish(EventBus.Event.cases.CallSettled.make({ callId }));
      }
    }),
  );

  // Atomically checks `active.size === 0` and clears `fiber` inside the same `SynchronizedRef` that `trackRunning`
  // updates, so a newly started call can never see a dying fiber and miss lease renewal.
  const renewLoop: Effect.Effect<void> = Effect.gen(function* () {
    yield* Effect.sleep(leaseRenewInterval);
    const keepGoing = yield* SynchronizedRef.modifyEffect(leases, (state) =>
      state.active.size === 0
        ? Effect.as(onIdleLeaseCheck, [false, { active: state.active, fiber: Option.none() }] as const)
        : Effect.succeed([true, state] as const),
    );
    if (!keepGoing) {
      return;
    }
    yield* store
      .renewLeases({ ownerInstanceId: instanceId, leaseExpiresAt: yield* laterDate(leaseDuration) })
      .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not renew background call leases", cause)));
    yield* renewLoop;
  });

  const trackRunning = (callId: BackgroundCallStore.CallId) =>
    SynchronizedRef.updateEffect(leases, (state) => {
      const active = new Set(state.active);
      active.add(callId);
      if (Option.isSome(state.fiber)) {
        return Effect.succeed({ active, fiber: state.fiber });
      }
      return Effect.map(Effect.forkIn(renewLoop, serviceScope), (fiber) => ({ active, fiber: Option.some(fiber) }));
    });

  const untrackRunning = (callId: BackgroundCallStore.CallId) =>
    SynchronizedRef.update(leases, (state) => {
      const active = new Set(state.active);
      active.delete(callId);
      return { active, fiber: state.fiber };
    });

  const resolveContextId = (meta: CallMeta) =>
    meta.contextId === undefined ? contexts.ensure(meta.contextKey) : Effect.succeed(meta.contextId);

  const limitExceededFor = (outcome: "session_limit" | "user_limit") =>
    new CallLimitExceeded({
      message:
        outcome === "session_limit"
          ? `Session reached the limit of ${backgroundMaxConcurrentPerSession} active background calls`
          : `User reached the limit of ${backgroundMaxConcurrentPerUser} active background calls`,
    });

  const sealPayload = (callId: BackgroundCallStore.CallId, payload: DeferredPayload) =>
    Effect.flatMap(encodePayloadJson(payload), (json) => encryption.encryptString(json, payloadRecord(callId)));

  const openPayload = Effect.fn("BackgroundCalls.openPayload")(function* (
    callId: BackgroundCallStore.CallId,
    sealed: Uint8Array,
  ) {
    const json = yield* encryption.decryptString(sealed, payloadRecord(callId));
    return yield* decodePayloadJson(json);
  });

  const sealResult = (callId: BackgroundCallStore.CallId, result: McpSchema.CallToolResult) =>
    Effect.flatMap(encodeBoundedResult(result, backgroundMaxResultBytes), (json) =>
      encryption.encryptString(json, resultRecord(callId)),
    );

  const openResult = (callId: BackgroundCallStore.CallId, sealed: Uint8Array | null) =>
    sealed === null
      ? Effect.succeed<McpSchema.CallToolResult | undefined>(undefined)
      : encryption.decryptString(sealed, resultRecord(callId)).pipe(Effect.flatMap(decodeResultJson));

  const sealSecret = (watchId: BackgroundCallStore.WatchId, secret: string) =>
    encryption.encryptString(secret, watchSecretRecord(watchId));

  const openSecret = (watchId: BackgroundCallStore.WatchId, sealed: Uint8Array | null) =>
    sealed === null
      ? Effect.succeed<string | null>(null)
      : encryption.decryptString(sealed, watchSecretRecord(watchId));

  const formatDetached = Effect.fn("BackgroundCalls.formatDetached")(function* (
    status: "running" | "pending_approval",
    callId: BackgroundCallStore.CallId,
    server: string,
    tool: string,
    approvalUrl?: string,
  ) {
    const next = `Use hub_call_status, hub_call_wait, or hub_call_watch with call_id ${callId} to get the outcome.`;
    const payload: DetachedResult =
      approvalUrl === undefined
        ? { status, call_id: callId, server, tool, next }
        : { status, call_id: callId, server, tool, approval_url: approvalUrl, next };
    const structuredContent = yield* encodeDetached(payload);
    const text =
      status === "pending_approval"
        ? `The call of ${tool} on ${server} awaits human approval` +
          (approvalUrl === undefined ? "" : ` at ${approvalUrl}`) +
          ` (call_id: ${callId}). ${next}`
        : `The call of ${tool} on ${server} is running in the background (call_id: ${callId}). ${next}`;
    return { content: [McpSchema.text(text)], structuredContent } satisfies McpSchema.CallToolResult;
  });

  const toCallSummary = (call: BackgroundCallStore.StoredCall): CallSummary => {
    const approvalUrl = call.status === "pending_approval" ? approvalUrlOf(call.approvalId) : undefined;
    const base: CallSummary = {
      call_id: call.id,
      server: call.server,
      tool: call.tool,
      status: call.status,
      started_at: DateTime.formatIso(call.startedAt),
      settled_at: call.settledAt === null ? null : DateTime.formatIso(call.settledAt),
    };
    return approvalUrl === undefined ? base : { ...base, approval_url: approvalUrl };
  };

  const toCallDetail = Effect.fn("BackgroundCalls.toCallDetail")(function* (
    call: BackgroundCallStore.StoredCall,
    includeWatches: boolean,
  ) {
    const result = yield* openResult(call.id, call.sealedResult);
    const approvalUrl = call.status === "pending_approval" ? approvalUrlOf(call.approvalId) : undefined;
    const watches = includeWatches ? (yield* store.listWatchesByCall(call.id)).map(toWatchSummary) : undefined;
    const detail: Types.Mutable<CallDetail> = {
      call_id: call.id,
      server: call.server,
      tool: call.tool,
      status: call.status,
      started_at: DateTime.formatIso(call.startedAt),
      settled_at: call.settledAt === null ? null : DateTime.formatIso(call.settledAt),
    };
    if (approvalUrl !== undefined) {
      detail.approval_url = approvalUrl;
    }
    if (result !== undefined) {
      detail.result = result;
    }
    if (call.errorMessage !== null) {
      detail.error = call.errorMessage;
    }
    if (watches !== undefined && watches.length > 0) {
      detail.watches = watches;
    }
    return detail;
  });

  const deliverWatch = Effect.fn("BackgroundCalls.deliverWatch")(function* (
    watch: BackgroundCallStore.StoredWatch,
  ): Effect.fn.Return<void, Failure | CryptoError.CryptoError | InvalidWatch> {
    const found = yield* store.findById(watch.callId);
    if (Option.isNone(found)) {
      return;
    }
    const call = found.value;
    if (!BackgroundCallStore.isSettledStatus(call.status)) {
      return;
    }
    const result = yield* openResult(call.id, call.sealedResult);
    const settledAt = call.settledAt ?? (yield* nowUtc);
    const payload: Types.Mutable<WebhookPayload> = {
      call_id: call.id,
      server: call.server,
      tool: call.tool,
      status: call.status,
      settled_at: DateTime.formatIso(settledAt),
    };
    if (result !== undefined) {
      payload.result = result;
    }
    if (call.errorMessage !== null) {
      payload.error = call.errorMessage;
    }
    const rawBody = yield* encodeBoundedWebhook(payload, backgroundMaxWebhookBytes);
    const bodyBytes = utf8Encoder.encode(rawBody);
    const secret = yield* openSecret(watch.id, watch.sealedSecret);

    const webhookId = `msg_${watch.id}`;
    const webhookTimestamp = Math.floor((yield* Clock.currentTimeMillis) / 1000).toString();

    let request = HttpClientRequest.post(watch.callbackUrl).pipe(
      HttpClientRequest.bodyUint8Array(bodyBytes, "application/json"),
      HttpClientRequest.setHeader("webhook-id", webhookId),
      HttpClientRequest.setHeader("webhook-timestamp", webhookTimestamp),
    );
    if (secret !== null) {
      const keyBytes = yield* decodeSigningKey(secret);
      const prefixBytes = utf8Encoder.encode(`${webhookId}.${webhookTimestamp}.`);
      const signedPayload = new Uint8Array(prefixBytes.byteLength + bodyBytes.byteLength);
      signedPayload.set(prefixBytes, 0);
      signedPayload.set(bodyBytes, prefixBytes.byteLength);
      const key = yield* Mac.key(Mac.hmacSha256, keyBytes);
      const signature = Base64.encode(yield* mac.sign(key, signedPayload));
      request = HttpClientRequest.setHeader(request, "webhook-signature", `v1,${signature}`);
    }

    const attempt = yield* webhookClient.execute(request).pipe(
      Effect.timeoutOrElse({
        duration: webhookTimeout,
        orElse: () =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: `Webhook delivery timed out after ${Duration.toSeconds(webhookTimeout)} seconds`,
              }),
            }),
          ),
      }),
      Effect.map((response) => ({ ok: response.status >= 200 && response.status < 300, status: response.status })),
      Effect.result,
    );

    if (Result.isSuccess(attempt) && attempt.success.ok) {
      yield* store.markWatchDelivered({
        id: watch.id,
        statusCode: attempt.success.status,
        deliveredAt: yield* nowDate,
      });
      return;
    }

    if (Result.isFailure(attempt)) {
      yield* Effect.logWarning("Webhook transport failed", attempt.failure.message).pipe(
        Effect.annotateLogs({ watchId: watch.id, callId: watch.callId }),
      );
    }

    // Trim transport errors to a generic message so `hub_call_status` cannot be used as a blind SSRF oracle.
    const { statusCode, error } = Result.match(attempt, {
      onSuccess: (res) => ({ statusCode: res.status, error: `Webhook returned HTTP ${res.status}` }),
      onFailure: () => ({ statusCode: null, error: webhookDeliveryFailedMessage }),
    });
    const attemptNumber = watch.attempts + 1;
    const retryDelay = webhookRetryDelays[attemptNumber - 1];
    if (retryDelay === undefined) {
      yield* store.markWatchFailed({ id: watch.id, statusCode, error });
      return;
    }
    const nextAttemptAt = yield* laterDate(retryDelay);
    yield* store.markWatchRetry({ id: watch.id, statusCode, error, nextAttemptAt });
    // Bounded single-shot wake-up for the scheduled retry; interrupted cleanly on shutdown.
    yield* Effect.forkIn(
      Effect.sleep(retryDelay).pipe(
        Effect.andThen(dispatchDueWatches(watch.callId)),
        Effect.catchCause((cause) => Effect.logWarning("Webhook retry dispatch failed", cause)),
      ),
      serviceScope,
    );
  });

  const dispatchDueWatches = Effect.fn("BackgroundCalls.dispatchDueWatches")(function* (
    callId?: BackgroundCallStore.CallId,
  ): Effect.fn.Return<number, Failure> {
    const due = yield* store.claimDueWatches({
      now: yield* nowDate,
      leaseUntil: yield* laterDate(webhookClaimLease),
      callId,
      limit: 50,
    });
    yield* Effect.forEach(
      due,
      (watch) =>
        deliverWatch(watch).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Webhook delivery failed unexpectedly", cause).pipe(
              Effect.annotateLogs({ watchId: watch.id, callId: watch.callId }),
            ),
          ),
        ),
      { concurrency: 4, discard: true },
    );
    return due.length;
  });

  const triggerWebhooks = (callId: BackgroundCallStore.CallId) =>
    Effect.forkIn(
      dispatchDueWatches(callId).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.logWarning("Could not dispatch call webhooks", cause)),
      ),
      serviceScope,
    ).pipe(Effect.asVoid);

  const settle = Effect.fn("BackgroundCalls.settle")(function* (input: {
    readonly callId: BackgroundCallStore.CallId;
    readonly status: BackgroundCallStore.SettledStatus;
    readonly result?: McpSchema.CallToolResult | undefined;
    readonly error?: string | undefined;
  }) {
    const sealedResult = input.result === undefined ? null : yield* sealResult(input.callId, input.result);
    const changed = yield* store.settle({
      id: input.callId,
      status: input.status,
      sealedResult,
      errorMessage: input.error ?? null,
      settledAt: yield* nowDate,
    });
    if (changed) {
      yield* events.publish(EventBus.Event.cases.CallSettled.make({ callId: input.callId }));
      yield* triggerWebhooks(input.callId);
    }
    return changed;
  });

  const expirePendingNow = Effect.fn("BackgroundCalls.expirePendingNow")(function* () {
    const expired = yield* store.expirePending({
      now: yield* nowDate,
      errorMessage: expiredErrorMessage,
    });
    for (const callId of expired) {
      yield* events.publish(EventBus.Event.cases.CallSettled.make({ callId }));
      yield* triggerWebhooks(callId);
    }
    return expired.length;
  });

  const scheduleExpiryTimer = (callId: BackgroundCallStore.CallId, expiresAt: DateTime.Utc) =>
    Effect.gen(function* () {
      const already = yield* Ref.modify(expiryTimers, (set) =>
        set.has(callId) ? ([true, set] as const) : ([false, new Set([...set, callId])] as const),
      );
      if (already) {
        return;
      }
      const nowMillis = yield* Clock.currentTimeMillis;
      const waitMillis = Math.max(0, DateTime.toEpochMillis(expiresAt) - nowMillis);
      yield* Effect.forkIn(
        Effect.sleep(Duration.millis(waitMillis)).pipe(
          Effect.andThen(expirePendingNow()),
          Effect.catchCause((cause) => Effect.logWarning("Could not expire pending background call", cause)),
          Effect.ensuring(
            Ref.update(expiryTimers, (set) => {
              const next = new Set(set);
              next.delete(callId);
              return next;
            }),
          ),
        ),
        serviceScope,
      );
    });

  const settleExit = Effect.fn("BackgroundCalls.settleExit")(function* (
    callId: BackgroundCallStore.CallId,
    exit: Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError>,
  ) {
    if (Exit.isFailure(exit)) {
      const error = Cause.findErrorOption(exit.cause);
      if (Option.isSome(error)) {
        const toolError = error.value;
        const result: Types.Mutable<McpSchema.CallToolResult> = {
          content: toolError.content,
          isError: true,
        };
        if (toolError.structuredContent !== undefined) {
          result.structuredContent = toolError.structuredContent;
        }
        yield* settle({ callId, status: "failed", result, error: errorTextOf(toolError) });
      } else {
        yield* settle({ callId, status: "failed", error: "The background tool call failed unexpectedly" });
      }
      return;
    }
    const answer = exit.value;
    if (isInputRequired(answer)) {
      yield* settle({
        callId,
        status: "failed",
        error: "The tool requested interactive input after detaching to the background",
      });
      return;
    }
    if (answer.isError === true) {
      yield* settle({ callId, status: "failed", result: answer, error: resultErrorText(answer) });
      return;
    }
    yield* settle({ callId, status: "completed", result: answer });
  });

  const recordSettleFailure = (callId: BackgroundCallStore.CallId, errorMessage: string) =>
    Ref.update(failedSettles, (map) => new Map(map).set(callId, errorMessage));

  const settleDetached = (
    callId: BackgroundCallStore.CallId,
    exit: Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError>,
  ) =>
    settleExit(callId, exit).pipe(
      Effect.retry({ schedule: settleRetrySchedule, times: settleRetryTimes }),
      Effect.catchCause((cause) =>
        recordSettleFailure(callId, `Could not persist background call outcome: ${causeSummary(cause)}`).pipe(
          Effect.andThen(
            Effect.logError("Could not persist background call outcome after retries", cause).pipe(
              Effect.annotateLogs({ callId }),
            ),
          ),
        ),
      ),
      Effect.ensuring(untrackRunning(callId)),
    );

  const failClaimed = Effect.fn("BackgroundCalls.failClaimed")(function* (
    callId: BackgroundCallStore.CallId,
    errorMessage: string,
  ) {
    yield* settle({ callId, status: "failed", error: errorMessage }).pipe(
      Effect.retry({ schedule: settleRetrySchedule, times: settleRetryTimes }),
      Effect.catchCause((cause) =>
        recordSettleFailure(callId, errorMessage).pipe(
          Effect.andThen(
            Effect.logError("Could not persist claimed background call failure", cause).pipe(
              Effect.annotateLogs({ callId, errorMessage }),
            ),
          ),
        ),
      ),
    );
  });

  const makeCallId = Effect.map(
    RandomId.make("cal_").pipe(Effect.provideService(SecureRandom.SecureRandom, random)),
    (id) => BackgroundCallStore.CallId.make(id),
  );

  const makeWatchId = Effect.map(
    RandomId.make("wch_").pipe(Effect.provideService(SecureRandom.SecureRandom, random)),
    (id) => BackgroundCallStore.WatchId.make(id),
  );

  const withApprovalWait = <A, E, R>(
    run: (remaining: Duration.Duration) => Effect.Effect<readonly [boolean, A], E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const budget = yield* InlineBudget;
      if (Option.isNone(budget)) {
        const [, value] = yield* run(backgroundAfter);
        return value;
      }
      // Serialize against any in-flight `runInline` detach transition so we wait for it to finish before deciding
      // whether this call is already detached or still inline.
      const gate = yield* SynchronizedRef.modifyEffect(budget.value.state, (current) =>
        InlineState.$is("Detached")(current) || InlineState.$is("PendingApproval")(current)
          ? Effect.succeed([Option.none<Deferred.Deferred<boolean>>(), current] as const)
          : Deferred.make<boolean>().pipe(
              Effect.tap((created) => Ref.set(budget.value.activeApproval, Option.some(created))),
              Effect.map((created) => [Option.some(created), current] as const),
            ),
      );
      if (Option.isNone(gate)) {
        const [, value] = yield* run(Duration.zero);
        return value;
      }
      const activeGate = gate.value;
      const now = yield* Clock.currentTimeMillis;
      const remaining = Duration.millis(Math.max(0, budget.value.deadlineMillis - now));
      const exit = yield* Effect.exit(run(remaining)).pipe(
        Effect.onExit((runExit) =>
          Ref.set(budget.value.activeApproval, Option.none()).pipe(
            Effect.andThen(
              Deferred.succeed(
                activeGate,
                Exit.match(runExit, {
                  onFailure: () => true,
                  onSuccess: (result) => (Exit.isSuccess(result) ? result.value[0] : true),
                }),
              ),
            ),
            Effect.asVoid,
          ),
        ),
      );
      if (Exit.isFailure(exit)) {
        return yield* Effect.failCause(exit.cause);
      }
      return exit.value[1];
    });

  const runInline = Effect.fn("BackgroundCalls.runInline")(function* (
    meta: CallMeta,
    maxWait: Duration.Duration,
    toolCall: McpServer.ToolCall,
    execute: (activeCall: McpServer.ToolCall) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError>,
  ) {
    if (Duration.isZero(maxWait)) {
      return yield* execute(toolCall);
    }
    const deadlineMillis = (yield* Clock.currentTimeMillis) + Duration.toMillis(maxWait);
    const activeApproval = yield* Ref.make<Option.Option<Deferred.Deferred<boolean>>>(Option.none());
    const attached = yield* Ref.make(true);
    let attachedSync = true;
    const state = yield* SynchronizedRef.make<InlineState>(InlineState.Inline());
    const done = yield* Deferred.make<Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError>>();

    const detachClient = Effect.sync(() => {
      attachedSync = false;
    }).pipe(Effect.andThen(Ref.set(attached, false)));

    // Gate progress, logs, and elicitation so once detached the call never notifies or asks for interactive input.
    const activeCall: McpServer.ToolCall = {
      get canElicit() {
        return attachedSync && toolCall.canElicit;
      },
      get canElicitUrl() {
        return attachedSync && toolCall.canElicitUrl;
      },
      elicited: toolCall.elicited,
      get wantsProgress() {
        return attachedSync && toolCall.wantsProgress;
      },
      progress: (notification) =>
        Effect.flatMap(Ref.get(attached), (ok) => (ok ? toolCall.progress(notification) : Effect.void)),
      log: (notification) => Effect.flatMap(Ref.get(attached), (ok) => (ok ? toolCall.log(notification) : Effect.void)),
    };

    const runner = Effect.gen(function* () {
      const exit = yield* Effect.exit(
        execute(activeCall).pipe(
          Effect.provideService(InlineBudget, Option.some({ deadlineMillis, activeApproval, state })),
        ),
      );
      type RunnerAction =
        | { readonly kind: "finish" }
        | { readonly kind: "settle"; readonly callId: BackgroundCallStore.CallId }
        | { readonly kind: "pending_approval" };
      const action = yield* SynchronizedRef.modify(state, (current): readonly [RunnerAction, InlineState] =>
        InlineState.$match(current, {
          Inline: (): readonly [RunnerAction, InlineState] => [{ kind: "finish" }, InlineState.Finished({ exit })],
          Finished: (): readonly [RunnerAction, InlineState] => [{ kind: "finish" }, current],
          Detached: ({ callId }): readonly [RunnerAction, InlineState] => [{ kind: "settle", callId }, current],
          PendingApproval: (): readonly [RunnerAction, InlineState] => [{ kind: "pending_approval" }, current],
          Cancelled: (): readonly [RunnerAction, InlineState] => [{ kind: "finish" }, current],
        }),
      );
      if (action.kind === "settle") {
        yield* settleDetached(action.callId, exit);
      } else if (action.kind === "finish") {
        yield* Deferred.succeed(done, exit);
      }
    });

    const fiber = yield* Effect.forkIn(runner, serviceScope);

    const cancelInline = SynchronizedRef.modifyEffect(state, (current) =>
      InlineState.$match(current, {
        Inline: () =>
          detachClient.pipe(
            Effect.andThen(Fiber.interrupt(fiber)),
            Effect.as([undefined, InlineState.Cancelled()] as const),
          ),
        Finished: () => Effect.succeed([undefined, current] as const),
        Detached: () => Effect.succeed([undefined, current] as const),
        PendingApproval: () => Effect.succeed([undefined, current] as const),
        Cancelled: () => Effect.succeed([undefined, current] as const),
      }),
    );

    const waitUntilDetach: Effect.Effect<Option.Option<Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError>>> =
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const remaining = Math.max(0, deadlineMillis - now);
        const result = yield* Effect.timeoutOption(Deferred.await(done), Duration.millis(remaining));
        if (Option.isSome(result)) {
          return result;
        }
        const approvalGate = yield* Ref.get(activeApproval);
        if (Option.isSome(approvalGate)) {
          const handedOff = yield* Deferred.await(approvalGate.value);
          if (handedOff) {
            return Option.some(yield* Deferred.await(done));
          }
          return yield* waitUntilDetach;
        }
        return Option.none();
      });

    const waited = yield* waitUntilDetach.pipe(Effect.onInterrupt(() => cancelInline));

    if (Option.isSome(waited)) {
      return yield* waited.value;
    }

    type DetachResult =
      | { readonly kind: "finished"; readonly exit: Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError> }
      | { readonly kind: "detached"; readonly callId: BackgroundCallStore.CallId }
      | { readonly kind: "wait_approval"; readonly gate: Deferred.Deferred<boolean> }
      | { readonly kind: "stay_inline" };

    const detachOrWait: Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError | Schema.SchemaError> = Effect.gen(
      function* () {
        // Uninterruptible so an interrupt cannot leave an untracked row. If detaching is refused (limit reached or DB
        // error), keep the already-running tool attached and return its result inline instead of killing it.
        const transition = yield* Effect.uninterruptible(
          SynchronizedRef.modifyEffect(state, (current) =>
            InlineState.$match(current, {
              Finished: ({ exit }): Effect.Effect<readonly [DetachResult, InlineState]> =>
                Effect.succeed([{ kind: "finished", exit }, current] as const),
              Detached: ({ callId }): Effect.Effect<readonly [DetachResult, InlineState]> =>
                Effect.succeed([{ kind: "detached", callId }, current] as const),
              PendingApproval: ({ callId }): Effect.Effect<readonly [DetachResult, InlineState]> =>
                Effect.succeed([{ kind: "detached", callId }, current] as const),
              Cancelled: (): Effect.Effect<readonly [DetachResult, InlineState]> =>
                Effect.die("An inline call was cancelled while detaching"),
              Inline: (): Effect.Effect<readonly [DetachResult, InlineState]> =>
                Effect.gen(function* () {
                  const approvalGate = yield* Ref.get(activeApproval);
                  if (Option.isSome(approvalGate)) {
                    return [{ kind: "wait_approval", gate: approvalGate.value }, current] as const;
                  }
                  const persisted = yield* Effect.gen(function* () {
                    const contextId = yield* resolveContextId(meta);
                    const callId = yield* makeCallId;
                    const outcome = yield* store.insertRunningBounded({
                      id: callId,
                      organizationId: meta.organizationId,
                      userId: meta.userId,
                      clientId: meta.clientId,
                      contextId,
                      kind: meta.kind,
                      server: meta.server,
                      resourceId: meta.resourceId,
                      connectionName: meta.connectionName,
                      tool: meta.tool,
                      ownerInstanceId: instanceId,
                      leaseExpiresAt: yield* laterDate(leaseDuration),
                      startedAt: yield* nowDate,
                      maxPerSession: backgroundMaxConcurrentPerSession,
                      maxPerUser: backgroundMaxConcurrentPerUser,
                    });
                    if (outcome !== "inserted") {
                      return yield* limitExceededFor(outcome);
                    }
                    yield* trackRunning(callId);
                    return callId;
                  }).pipe(Effect.result);
                  if (Result.isFailure(persisted)) {
                    yield* Effect.logWarning(
                      "Could not detach background call; keeping it attached inline",
                      persisted.failure,
                    );
                    return [{ kind: "stay_inline" }, current] as const;
                  }
                  yield* detachClient;
                  return [
                    { kind: "detached", callId: persisted.success },
                    InlineState.Detached({ callId: persisted.success }),
                  ] as const;
                }),
            }),
          ),
        );

        if (transition.kind === "finished") {
          return yield* transition.exit;
        }
        if (transition.kind === "wait_approval") {
          const handedOff = yield* Deferred.await(transition.gate).pipe(Effect.onInterrupt(() => cancelInline));
          if (handedOff) {
            return yield* yield* Deferred.await(done).pipe(Effect.onInterrupt(() => cancelInline));
          }
          const nextWaited = yield* waitUntilDetach.pipe(Effect.onInterrupt(() => cancelInline));
          if (Option.isSome(nextWaited)) {
            return yield* nextWaited.value;
          }
          return yield* detachOrWait;
        }
        if (transition.kind === "stay_inline") {
          const exit = yield* Deferred.await(done).pipe(Effect.onInterrupt(() => cancelInline));
          return yield* exit;
        }
        return yield* formatDetached("running", transition.callId, meta.server, meta.tool);
      },
    );

    return yield* detachOrWait;
  });

  const startRunning = Effect.fn("BackgroundCalls.startRunning")(function* (
    meta: CallMeta,
    execute: Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError>,
  ) {
    const contextId = yield* resolveContextId(meta);
    const callId = yield* makeCallId;
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const outcome = yield* store.insertRunningBounded({
          id: callId,
          organizationId: meta.organizationId,
          userId: meta.userId,
          clientId: meta.clientId,
          contextId,
          kind: meta.kind,
          server: meta.server,
          resourceId: meta.resourceId,
          connectionName: meta.connectionName,
          tool: meta.tool,
          ownerInstanceId: instanceId,
          leaseExpiresAt: yield* laterDate(leaseDuration),
          startedAt: yield* nowDate,
          maxPerSession: backgroundMaxConcurrentPerSession,
          maxPerUser: backgroundMaxConcurrentPerUser,
        });
        if (outcome !== "inserted") {
          return yield* limitExceededFor(outcome);
        }
        yield* trackRunning(callId);
        yield* Effect.forkIn(
          Effect.exit(execute).pipe(Effect.flatMap((exit) => settleDetached(callId, exit))),
          serviceScope,
        );
      }),
    );
    return yield* formatDetached("running", callId, meta.server, meta.tool);
  });

  const registerPendingApproval = Effect.fn("BackgroundCalls.registerPendingApproval")(function* (
    input: PendingApprovalInput,
  ) {
    type RegisterAction =
      | { readonly kind: "transitioned"; readonly callId: BackgroundCallStore.CallId }
      | { readonly kind: "already_settled"; readonly callId: BackgroundCallStore.CallId }
      | { readonly kind: "upsert" };

    const budget = yield* InlineBudget;
    let action: RegisterAction = { kind: "upsert" };
    if (Option.isSome(budget)) {
      // Serialize with `runInline`'s detach transition so an in-flight detach finishes first and gets transitioned
      // in-place instead of creating a duplicate row. If the detached row already settled (e.g. sweep failed it),
      // surface `CallAlreadySettled` rather than inserting a hidden orphan row.
      action = yield* SynchronizedRef.modifyEffect(budget.value.state, (current) =>
        InlineState.$match(current, {
          Detached: ({ callId: detachedId }): Effect.Effect<readonly [RegisterAction, InlineState], Failure> =>
            Effect.gen(function* () {
              const sealedPayload = yield* sealPayload(detachedId, input.payload);
              const transitioned = yield* store.transitionRunningToPendingApproval({
                id: detachedId,
                approvalId: input.approvalId,
                sealedPayload,
                expiresAt: DateTime.toDateUtc(input.expiresAt),
              });
              yield* untrackRunning(detachedId);
              if (!transitioned) {
                return [{ kind: "already_settled", callId: detachedId }, current] as const;
              }
              return [
                { kind: "transitioned", callId: detachedId },
                InlineState.PendingApproval({ callId: detachedId }),
              ] as const;
            }),
          PendingApproval: ({ callId }): Effect.Effect<readonly [RegisterAction, InlineState], Failure> =>
            Effect.succeed([{ kind: "transitioned", callId }, current] as const),
          Inline: (): Effect.Effect<readonly [RegisterAction, InlineState], Failure> =>
            Effect.succeed([{ kind: "upsert" }, current] as const),
          Finished: (): Effect.Effect<readonly [RegisterAction, InlineState], Failure> =>
            Effect.succeed([{ kind: "upsert" }, current] as const),
          Cancelled: (): Effect.Effect<readonly [RegisterAction, InlineState], Failure> =>
            Effect.succeed([{ kind: "upsert" }, current] as const),
        }),
      );
    }

    if (action.kind === "already_settled") {
      return yield* new CallAlreadySettled({ callId: action.callId });
    }

    let callId: BackgroundCallStore.CallId;
    if (action.kind === "transitioned") {
      callId = action.callId;
    } else {
      const contextId = yield* resolveContextId(input);
      const candidateId = yield* makeCallId;
      const sealedPayload = yield* sealPayload(candidateId, input.payload);
      const bounded = yield* store.upsertPendingApprovalBounded({
        id: candidateId,
        organizationId: input.organizationId,
        userId: input.userId,
        clientId: input.clientId,
        contextId,
        approvalId: input.approvalId,
        kind: input.kind,
        server: input.server,
        resourceId: input.resourceId,
        connectionName: input.connectionName,
        tool: input.tool,
        sealedPayload,
        expiresAt: DateTime.toDateUtc(input.expiresAt),
        startedAt: yield* nowDate,
        maxPerSession: backgroundMaxConcurrentPerSession,
        maxPerUser: backgroundMaxConcurrentPerUser,
      });
      if (bounded.outcome === "session_limit" || bounded.outcome === "user_limit") {
        return yield* limitExceededFor(bounded.outcome);
      }
      callId = bounded.id;
    }
    yield* scheduleExpiryTimer(callId, input.expiresAt);
    // If the approval was decided between `waitForApproval` timing out and the upsert, wake the worker immediately.
    const approvalState = yield* approvals.findState(input.approvalId);
    if (Option.isNone(approvalState) || approvalState.value.status !== "pending") {
      yield* events.publish(EventBus.Event.cases.ApprovalDecided.make({ approvalId: input.approvalId }));
    }
    return yield* formatDetached("pending_approval", callId, input.server, input.tool, approvalUrlOf(input.approvalId));
  });

  const forkClaimedExecution = Effect.fn("BackgroundCalls.forkClaimedExecution")(function* (
    callId: BackgroundCallStore.CallId,
    execute: Effect.Effect<McpSchema.CallToolResult, McpError.McpToolError>,
  ) {
    yield* Effect.uninterruptible(
      trackRunning(callId).pipe(
        Effect.andThen(
          Effect.forkIn(
            Effect.exit(execute).pipe(Effect.flatMap((exit) => settleDetached(callId, exit))),
            serviceScope,
          ),
        ),
      ),
    );
  });

  const status = Effect.fn("BackgroundCalls.status")(function* (owner: Owner, callId: BackgroundCallStore.CallId) {
    yield* expirePendingNow();
    const found = yield* store.findOwned({ id: callId, userId: owner.userId, contextId: owner.contextId });
    if (Option.isNone(found)) {
      return yield* new CallNotFound({ callId });
    }
    return yield* toCallDetail(found.value, true);
  });

  const list = Effect.fn("BackgroundCalls.list")(function* (
    owner: Owner,
    options: {
      readonly statuses?: ReadonlyArray<BackgroundCallStore.CallStatus> | undefined;
      readonly limit: number;
    },
  ) {
    yield* expirePendingNow();
    const rows = yield* store.listOwned({
      userId: owner.userId,
      contextId: owner.contextId,
      statuses: options.statuses,
      limit: options.limit,
    });
    return rows.map(toCallSummary);
  });

  const wait = Effect.fn("BackgroundCalls.wait")(function* (request: WaitRequest) {
    const uniqueIds = [...new Set(request.callIds)];
    if (uniqueIds.length === 0) {
      return yield* new InvalidWait({ message: "Pass at least one call_id" });
    }
    if (request.mode === "at_least") {
      if (request.count === undefined) {
        return yield* new InvalidWait({ message: 'mode "at_least" requires count' });
      }
      if (request.count < 1 || request.count > uniqueIds.length) {
        return yield* new InvalidWait({
          message: `count must be between 1 and ${uniqueIds.length}`,
        });
      }
    } else if (request.count !== undefined) {
      return yield* new InvalidWait({ message: 'count is only valid with mode "at_least"' });
    }
    const timeoutSeconds = Math.min(Math.max(1, request.timeoutSeconds), maxWaitTimeoutSeconds);
    const idSet = new Set<string>(uniqueIds);

    const readAll = Effect.gen(function* () {
      yield* expirePendingNow();
      const rows = yield* store.findManyOwned({
        ids: uniqueIds,
        userId: request.owner.userId,
        contextId: request.owner.contextId,
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      const ordered: Array<BackgroundCallStore.StoredCall> = [];
      for (const id of uniqueIds) {
        const found = byId.get(id);
        if (found === undefined) {
          return yield* new CallNotFound({ callId: id });
        }
        ordered.push(found);
      }
      return ordered;
    });

    const isSatisfied = (calls: ReadonlyArray<BackgroundCallStore.StoredCall>): boolean => {
      if (request.failFast && calls.some((call) => failedStatuses.has(call.status))) {
        return true;
      }
      const settled = calls.filter((call) => BackgroundCallStore.isSettledStatus(call.status)).length;
      if (request.mode === "any") {
        return settled >= 1;
      }
      if (request.mode === "at_least") {
        return settled >= (request.count ?? 1);
      }
      return settled === calls.length;
    };

    const started = yield* Clock.currentTimeMillis;
    const subscription = yield* events.subscribe;
    const woke: Effect.Effect<void> = Effect.flatMap(PubSub.take(subscription), (event) =>
      EventBus.Event.guards.Resync(event) ||
      EventBus.Event.guards.ApprovalDecided(event) ||
      (EventBus.Event.guards.CallSettled(event) && idSet.has(event.callId))
        ? Effect.void
        : woke,
    );

    const loop: Effect.Effect<ReadonlyArray<BackgroundCallStore.StoredCall>, CallNotFound | Failure> = Effect.gen(
      function* () {
        const calls = yield* readAll;
        if (isSatisfied(calls)) {
          return calls;
        }
        if (request.toolCall !== undefined && request.toolCall.wantsProgress) {
          const elapsed = ((yield* Clock.currentTimeMillis) - started) / 1000;
          yield* request.toolCall.progress({
            progress: elapsed,
            total: timeoutSeconds,
            message: "Waiting for background calls",
          });
        }
        const waitFor = yield* sleepDuration(calls);
        yield* Effect.timeoutOption(woke, waitFor);
        return yield* loop;
      },
    );

    const waited = yield* Effect.timeoutOption(loop, Duration.seconds(timeoutSeconds));
    if (Option.isSome(waited)) {
      const details = yield* Effect.forEach(waited.value, (call) => toCallDetail(call, false));
      return { timed_out: false, calls: details } satisfies WaitResult;
    }
    const latest = yield* readAll;
    const details = yield* Effect.forEach(latest, (call) => toCallDetail(call, false));
    return { timed_out: !isSatisfied(latest), calls: details } satisfies WaitResult;
  }, Effect.scoped);

  const validateCallbackUrl = Effect.fn("BackgroundCalls.validateCallbackUrl")(function* (raw: string) {
    const parsed = yield* parseUrl(raw);
    if (parsed.protocol !== "https:") {
      return yield* new InvalidWatch({ message: "callback_url must use https" });
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return yield* new InvalidWatch({ message: "callback_url must not contain credentials" });
    }
    const refused = yield* networkGuard.checkPublicHost(parsed.hostname);
    if (Option.isSome(refused)) {
      return yield* new InvalidWatch({ message: "callback_url refused: host must resolve to a public address" });
    }
    return parsed.href;
  });

  const watch = Effect.fn("BackgroundCalls.watch")(function* (
    owner: Owner,
    input: {
      readonly callId: BackgroundCallStore.CallId;
      readonly callbackUrl: string;
      readonly signingKey?: string | undefined;
    },
  ) {
    yield* expirePendingNow();
    const found = yield* store.findOwned({
      id: input.callId,
      userId: owner.userId,
      contextId: owner.contextId,
    });
    if (Option.isNone(found)) {
      return yield* new CallNotFound({ callId: input.callId });
    }
    if (input.signingKey !== undefined) {
      yield* decodeSigningKey(input.signingKey);
    }
    const normalizedUrl = yield* validateCallbackUrl(input.callbackUrl);
    const watchId = yield* makeWatchId;
    const sealedSecret = input.signingKey === undefined ? null : yield* sealSecret(watchId, input.signingKey);
    const now = yield* nowDate;
    const call = found.value;
    const alreadySettled = BackgroundCallStore.isSettledStatus(call.status);
    const inserted = yield* store.insertWatchBounded({
      id: watchId,
      callId: call.id,
      callbackUrl: normalizedUrl,
      sealedSecret,
      nextAttemptAt: alreadySettled ? now : null,
      createdAt: now,
      maxWatches: backgroundMaxWatchesPerCall,
    });
    if (!inserted) {
      return yield* new InvalidWatch({
        message: `Call ${input.callId} already has the maximum of ${backgroundMaxWatchesPerCall} watches`,
      });
    }
    if (alreadySettled) {
      yield* triggerWebhooks(call.id);
    } else if (call.status === "pending_approval" && call.expiresAt !== null) {
      yield* scheduleExpiryTimer(call.id, call.expiresAt);
    }
    const result: WatchRegistered = {
      watch_id: watchId,
      call_id: call.id,
      callback_url: normalizedUrl,
      status: "pending",
    };
    return result;
  });

  const sweepOnce = Effect.gen(function* () {
    const expired = yield* expirePendingNow();
    // Flush any previously failed settle writes with their real error before failing expired leases as a restart.
    const pendingFailed = [...(yield* Ref.get(failedSettles))];
    for (const [callId, errorMessage] of pendingFailed) {
      const settled = yield* store
        .settle({
          id: callId,
          status: "failed",
          sealedResult: null,
          errorMessage,
          settledAt: yield* nowDate,
        })
        .pipe(Effect.result);
      if (Result.isFailure(settled)) {
        yield* Effect.logWarning("Could not flush failed background call settle", settled.failure).pipe(
          Effect.annotateLogs({ callId }),
        );
      } else {
        yield* Ref.update(failedSettles, (map) => {
          const next = new Map(map);
          next.delete(callId);
          return next;
        });
        if (settled.success) {
          yield* events.publish(EventBus.Event.cases.CallSettled.make({ callId }));
          yield* triggerWebhooks(callId);
        }
      }
    }
    const stillFailed = [...(yield* Ref.get(failedSettles)).keys()];
    const abandonedIds = yield* store.failExpiredLeases({
      now: yield* nowDate,
      errorMessage: restartErrorMessage,
      excludeIds: stillFailed,
    });
    for (const callId of abandonedIds) {
      yield* events.publish(EventBus.Event.cases.CallSettled.make({ callId }));
      yield* triggerWebhooks(callId);
    }
    const webhooksAttempted = yield* dispatchDueWatches();
    return { expired, abandoned: abandonedIds.length, webhooksAttempted };
  });

  return BackgroundCalls.of({
    instanceId,
    backgroundAfter,
    runInline,
    withApprovalWait,
    startRunning,
    registerPendingApproval,
    formatDetached,
    status,
    list,
    wait,
    watch,
    forkClaimedExecution,
    failClaimed,
    openPayload,
    settle,
    sweepOnce,
  });
});

export const BackgroundCallsLive: Layer.Layer<
  BackgroundCalls,
  never,
  | BackgroundCallStore.BackgroundCallStore
  | Approvals.Approvals
  | McpContexts.McpContexts
  | Encryption.Encryption
  | EventBus.EventBus
  | NetworkGuard.NetworkGuard
  | AuthConfig.AuthConfig
  | ServerConfig.ServerConfig
> = Layer.effect(BackgroundCalls, makeBackgroundCalls()).pipe(
  Layer.provide(
    Layer.mergeAll(SecureRandom.layerWebCrypto, Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
  ),
);
