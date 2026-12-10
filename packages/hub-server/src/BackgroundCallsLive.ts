import type * as Approval from "@agx-hub/domain/Approval";
import type * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type * as CryptoError from "effect/crypto/CryptoError";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import type * as Types from "effect/Types";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as AuthConfig from "./AuthConfig.ts";
import * as BackgroundCallStore from "./BackgroundCallStore.ts";
import * as Encryption from "./Encryption.ts";
import * as EventBus from "./EventBus.ts";
import * as NetworkGuard from "./NetworkGuard.ts";
import * as RandomId from "./RandomId.ts";
import * as ServerConfig from "./ServerConfig.ts";
import {
  BackgroundCalls,
  CallNotFound,
  DeferredPayload,
  DetachedResult,
  InvalidWait,
  InvalidWatch,
  WebhookPayload,
  expiredErrorMessage,
  leaseDuration,
  leaseRenewInterval,
  maxWaitTimeoutSeconds,
  restartErrorMessage,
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

const isInputRequired = (answer: McpServer.ToolAnswer): answer is McpServer.InputRequired =>
  Predicate.isTagged(answer, "InputRequired");

const errorTextOf = (error: McpError.McpToolError): string => {
  const parts = error.content.flatMap((block) =>
    block.type === "text" && Predicate.isString(block["text"]) ? [block["text"]] : [],
  );
  return parts.length > 0 ? parts.join("\n") : error.message;
};

const resultErrorText = (result: McpSchema.CallToolResult): string => {
  const parts = result.content.flatMap((block) =>
    block.type === "text" && Predicate.isString(block["text"]) ? [block["text"]] : [],
  );
  return parts.length > 0 ? parts.join("\n") : "Tool returned an error result";
};

type InlineState = Data.TaggedEnum<{
  Inline: Record<never, never>;
  Finished: { readonly exit: Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError> };
  Detached: { readonly callId: BackgroundCallStore.CallId };
  Cancelled: Record<never, never>;
}>;
const InlineState = Data.taggedEnum<InlineState>();

const parseUrl = (raw: string): Effect.Effect<URL, InvalidWatch> =>
  Effect.try({
    try: () => new URL(raw),
    catch: () => new InvalidWatch({ message: `Invalid callback_url: ${raw}` }),
  });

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
  const encryption = yield* Encryption.Encryption;
  const events = yield* EventBus.EventBus;
  const networkGuard = yield* NetworkGuard.NetworkGuard;
  const httpClient = yield* HttpClient.HttpClient;
  const authConfig = yield* AuthConfig.AuthConfig;
  const { backgroundAfter } = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const mac = yield* Mac.Mac;
  const serviceScope = yield* Scope.Scope;

  const instanceId = yield* RandomId.make("cal_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
  const origin = authConfig.publicUrl.origin;

  // Enforce HTTPS on every hop before `NetworkGuard.guardPublic` wraps `followRedirects`, so redirects to HTTP or
  // internal/loopback addresses are refused regardless of `AGX_HUB_ALLOWED_NETWORKS`.
  const httpsOnly = HttpClient.transform(httpClient, (response, request) =>
    new URL(request.url).protocol === "https:"
      ? response
      : Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "Callback URL must use https",
            }),
          }),
        ),
  );
  const webhookClient = networkGuard.guardPublic(httpsOnly);

  const nowUtc = Effect.map(Clock.currentTimeMillis, (millis) => DateTime.toUtc(DateTime.makeUnsafe(millis)));
  const nowDate = Effect.map(nowUtc, DateTime.toDateUtc);
  const laterDate = (duration: Duration.Duration) =>
    Effect.map(nowUtc, (at) => DateTime.toDateUtc(DateTime.addDuration(at, duration)));

  const approvalUrlOf = (approvalId: Approval.ApprovalId | null): string | undefined =>
    approvalId === null ? undefined : `${origin}/approvals?id=${approvalId}`;

  const activeRunning = yield* Ref.make<ReadonlySet<BackgroundCallStore.CallId>>(new Set());
  const leaseFiber = yield* SynchronizedRef.make<Option.Option<Fiber.Fiber<void, never>>>(Option.none());
  const expiryTimers = yield* Ref.make<ReadonlySet<BackgroundCallStore.CallId>>(new Set());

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

  const ensureLeaseRenew = SynchronizedRef.updateEffect(leaseFiber, (current) => {
    if (Option.isSome(current)) {
      return Effect.succeed(current);
    }
    const loop: Effect.Effect<void> = Effect.gen(function* () {
      yield* Effect.sleep(leaseRenewInterval);
      const count = (yield* Ref.get(activeRunning)).size;
      if (count === 0) {
        yield* SynchronizedRef.set(leaseFiber, Option.none());
        return;
      }
      yield* store
        .renewLeases({ ownerInstanceId: instanceId, leaseExpiresAt: yield* laterDate(leaseDuration) })
        .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not renew background call leases", cause)));
      yield* loop;
    });
    return Effect.asSome(Effect.forkIn(loop, serviceScope));
  });

  const trackRunning = (callId: BackgroundCallStore.CallId) =>
    Ref.update(activeRunning, (set) => new Set([...set, callId])).pipe(Effect.andThen(ensureLeaseRenew));

  const untrackRunning = (callId: BackgroundCallStore.CallId) =>
    Ref.update(activeRunning, (set) => {
      const next = new Set(set);
      next.delete(callId);
      return next;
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
    Effect.flatMap(encodeResultJson(result), (json) => encryption.encryptString(json, resultRecord(callId)));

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
  ): Effect.fn.Return<void, Failure | CryptoError.CryptoError> {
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
    const rawBody = yield* encodeWebhookJson(payload);
    const encoder = new TextEncoder();
    const bodyBytes = encoder.encode(rawBody);
    const secret = yield* openSecret(watch.id, watch.sealedSecret);

    let request = HttpClientRequest.post(watch.callbackUrl).pipe(
      HttpClientRequest.bodyUint8Array(bodyBytes, "application/json"),
    );
    if (secret !== null) {
      const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(secret));
      const signature = Hex.encode(yield* mac.sign(key, bodyBytes));
      request = HttpClientRequest.setHeader(request, "X-Hub-Signature-256", `sha256=${signature}`);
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

    const { statusCode, error } = Result.match(attempt, {
      onSuccess: (res) => ({ statusCode: res.status, error: `Webhook returned HTTP ${res.status}` }),
      onFailure: (failure) => ({ statusCode: null, error: failure.message }),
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

  const makeCallId = Effect.map(
    RandomId.make("cal_").pipe(Effect.provideService(SecureRandom.SecureRandom, random)),
    (id) => BackgroundCallStore.CallId.make(id),
  );

  const makeWatchId = Effect.map(
    RandomId.make("wch_").pipe(Effect.provideService(SecureRandom.SecureRandom, random)),
    (id) => BackgroundCallStore.WatchId.make(id),
  );

  const runInline = Effect.fn("BackgroundCalls.runInline")(function* (
    meta: CallMeta,
    maxWait: Duration.Duration,
    execute: Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError>,
  ) {
    if (Duration.isZero(maxWait)) {
      return yield* execute;
    }
    const state = yield* SynchronizedRef.make<InlineState>(InlineState.Inline());
    const done = yield* Deferred.make<Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError>>();

    const runner = Effect.gen(function* () {
      const exit = yield* Effect.exit(execute);
      const detachedId = yield* SynchronizedRef.modify(state, (current) =>
        InlineState.$match(current, {
          Inline: () => [Option.none<BackgroundCallStore.CallId>(), InlineState.Finished({ exit })] as const,
          Finished: () => [Option.none<BackgroundCallStore.CallId>(), current] as const,
          Detached: ({ callId }) => [Option.some(callId), current] as const,
          Cancelled: () => [Option.none<BackgroundCallStore.CallId>(), current] as const,
        }),
      );
      if (Option.isSome(detachedId)) {
        yield* settleExit(detachedId.value, exit).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Could not settle detached background call", cause)),
          Effect.ensuring(untrackRunning(detachedId.value)),
        );
      } else {
        yield* Deferred.succeed(done, exit);
      }
    });

    const fiber = yield* Effect.forkIn(runner, serviceScope);
    const waited = yield* Effect.timeoutOption(Deferred.await(done), maxWait).pipe(
      Effect.onInterrupt(() =>
        SynchronizedRef.modifyEffect(state, (current) =>
          InlineState.$match(current, {
            Inline: () => Effect.as(Fiber.interrupt(fiber), [undefined, InlineState.Cancelled()] as const),
            Finished: () => Effect.succeed([undefined, current] as const),
            Detached: () => Effect.succeed([undefined, current] as const),
            Cancelled: () => Effect.succeed([undefined, current] as const),
          }),
        ),
      ),
    );

    if (Option.isSome(waited)) {
      return yield* waited.value;
    }

    type DetachResult =
      | { readonly kind: "finished"; readonly exit: Exit.Exit<McpServer.ToolAnswer, McpError.McpToolError> }
      | { readonly kind: "detached"; readonly callId: BackgroundCallStore.CallId };

    const transition = yield* SynchronizedRef.modifyEffect(state, (current) =>
      InlineState.$match(current, {
        Finished: ({ exit }): Effect.Effect<readonly [DetachResult, InlineState], Failure> =>
          Effect.succeed([{ kind: "finished", exit }, current] as const),
        Detached: ({ callId }): Effect.Effect<readonly [DetachResult, InlineState], Failure> =>
          Effect.succeed([{ kind: "detached", callId }, current] as const),
        Cancelled: (): Effect.Effect<readonly [DetachResult, InlineState], Failure> =>
          Effect.die("An inline call was cancelled while detaching"),
        Inline: (): Effect.Effect<readonly [DetachResult, InlineState], Failure> =>
          Effect.gen(function* () {
            const callId = yield* makeCallId;
            yield* store.insertRunning({
              id: callId,
              organizationId: meta.organizationId,
              userId: meta.userId,
              clientId: meta.clientId,
              contextId: meta.contextId,
              kind: meta.kind,
              server: meta.server,
              resourceId: meta.resourceId,
              connectionName: meta.connectionName,
              tool: meta.tool,
              ownerInstanceId: instanceId,
              leaseExpiresAt: yield* laterDate(leaseDuration),
              startedAt: yield* nowDate,
            });
            yield* trackRunning(callId);
            return [{ kind: "detached", callId }, InlineState.Detached({ callId })] as const;
          }),
      }),
    );

    if (transition.kind === "finished") {
      return yield* transition.exit;
    }
    return yield* formatDetached("running", transition.callId, meta.server, meta.tool);
  });

  const startRunning = Effect.fn("BackgroundCalls.startRunning")(function* (
    meta: CallMeta,
    execute: Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError>,
  ) {
    const callId = yield* makeCallId;
    yield* store.insertRunning({
      id: callId,
      organizationId: meta.organizationId,
      userId: meta.userId,
      clientId: meta.clientId,
      contextId: meta.contextId,
      kind: meta.kind,
      server: meta.server,
      resourceId: meta.resourceId,
      connectionName: meta.connectionName,
      tool: meta.tool,
      ownerInstanceId: instanceId,
      leaseExpiresAt: yield* laterDate(leaseDuration),
      startedAt: yield* nowDate,
    });
    yield* trackRunning(callId);
    yield* Effect.forkIn(
      Effect.exit(execute).pipe(
        Effect.flatMap((exit) => settleExit(callId, exit)),
        Effect.catchCause((cause) => Effect.logWarning("Could not settle started background call", cause)),
        Effect.ensuring(untrackRunning(callId)),
      ),
      serviceScope,
    );
    return yield* formatDetached("running", callId, meta.server, meta.tool);
  });

  const registerPendingApproval = Effect.fn("BackgroundCalls.registerPendingApproval")(function* (
    input: PendingApprovalInput,
  ) {
    const candidateId = yield* makeCallId;
    const sealedPayload = yield* sealPayload(candidateId, input.payload);
    const callId = yield* store.upsertPendingApproval({
      id: candidateId,
      organizationId: input.organizationId,
      userId: input.userId,
      clientId: input.clientId,
      contextId: input.contextId,
      approvalId: input.approvalId,
      kind: input.kind,
      server: input.server,
      resourceId: input.resourceId,
      connectionName: input.connectionName,
      tool: input.tool,
      sealedPayload,
      expiresAt: DateTime.toDateUtc(input.expiresAt),
      startedAt: yield* nowDate,
    });
    yield* scheduleExpiryTimer(callId, input.expiresAt);
    return yield* formatDetached("pending_approval", callId, input.server, input.tool, approvalUrlOf(input.approvalId));
  });

  const forkClaimedExecution = Effect.fn("BackgroundCalls.forkClaimedExecution")(function* (
    callId: BackgroundCallStore.CallId,
    execute: Effect.Effect<McpSchema.CallToolResult, McpError.McpToolError>,
  ) {
    yield* trackRunning(callId);
    yield* Effect.forkIn(
      Effect.exit(execute).pipe(
        Effect.flatMap((exit) => settleExit(callId, exit)),
        Effect.catchCause((cause) => Effect.logWarning("Could not settle approved background call", cause)),
        Effect.ensuring(untrackRunning(callId)),
      ),
      serviceScope,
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
      return yield* new InvalidWatch({ message: `callback_url refused: ${refused.value}` });
    }
    return parsed.href;
  });

  const watch = Effect.fn("BackgroundCalls.watch")(function* (
    owner: Owner,
    input: {
      readonly callId: BackgroundCallStore.CallId;
      readonly callbackUrl: string;
      readonly secret?: string | undefined;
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
    const normalizedUrl = yield* validateCallbackUrl(input.callbackUrl);
    const watchId = yield* makeWatchId;
    const sealedSecret = input.secret === undefined ? null : yield* sealSecret(watchId, input.secret);
    const now = yield* nowDate;
    const call = found.value;
    const alreadySettled = BackgroundCallStore.isSettledStatus(call.status);
    yield* store.insertWatch({
      id: watchId,
      callId: call.id,
      callbackUrl: normalizedUrl,
      sealedSecret,
      nextAttemptAt: alreadySettled ? now : null,
      createdAt: now,
    });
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
    const abandonedIds = yield* store.failExpiredLeases({
      now: yield* nowDate,
      errorMessage: restartErrorMessage,
    });
    for (const callId of abandonedIds) {
      yield* events.publish(EventBus.Event.cases.CallSettled.make({ callId }));
    }
    const webhooksAttempted = yield* dispatchDueWatches();
    return { expired, abandoned: abandonedIds.length, webhooksAttempted };
  });

  return BackgroundCalls.of({
    instanceId,
    backgroundAfter,
    runInline,
    startRunning,
    registerPendingApproval,
    formatDetached,
    status,
    list,
    wait,
    watch,
    forkClaimedExecution,
    openPayload,
    settle,
    sweepOnce,
  });
});

export const BackgroundCallsLive: Layer.Layer<
  BackgroundCalls,
  never,
  | BackgroundCallStore.BackgroundCallStore
  | Encryption.Encryption
  | EventBus.EventBus
  | NetworkGuard.NetworkGuard
  | HttpClient.HttpClient
  | AuthConfig.AuthConfig
  | ServerConfig.ServerConfig
> = Layer.effect(BackgroundCalls, makeBackgroundCalls()).pipe(
  Layer.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
  Layer.provide(SecureRandom.layerWebCrypto),
);
