import * as Approval from "@agx-hub/domain/Approval";
import * as Client from "@agx-hub/domain/Client";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Resource from "@agx-hub/domain/Resource";
import * as Selection from "@agx-hub/domain/Selection";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { grantedFor, grantedMessage } from "./AccessGrantsLive.ts";
import * as Approvals from "./Approvals.ts";
import { AuthStore } from "./AuthStore.ts";
import * as BackgroundCallStore from "./BackgroundCallStore.ts";
import * as BackgroundCalls from "./BackgroundCalls.ts";
import { ClientStore } from "./ClientStore.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as HarnessAuth from "./HarnessAuth.ts";
import * as McpContexts from "./McpContexts.ts";
import * as McpManagement from "./McpManagement.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as Unexpected from "./Unexpected.ts";
import * as UpstreamTools from "./UpstreamTools.ts";
import { BackgroundCallWorker } from "./BackgroundCallWorker.ts";

const decodeApprovalId = Schema.decodeUnknownOption(Approval.ApprovalId);

const laterDate = (duration: Duration.Duration) =>
  Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.toDateUtc(DateTime.addDuration(DateTime.toUtc(DateTime.makeUnsafe(millis)), duration)),
  );

export const makeBackgroundCallWorker = Effect.fn("makeBackgroundCallWorker")(function* () {
  const store = yield* BackgroundCallStore.BackgroundCallStore;
  const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
  const approvals = yield* Approvals.Approvals;
  const upstreamTools = yield* UpstreamTools.UpstreamTools;
  const mcpManagement = yield* McpManagement.McpManagement;
  const configuration = yield* Configuration.Configuration;
  const contexts = yield* McpContexts.McpContexts;
  const authStore = yield* AuthStore;
  const clientStore = yield* ClientStore;
  const events = yield* EventBus.EventBus;

  const executeUpstream = Effect.fn("BackgroundCallWorker.executeUpstream")(function* (
    call: BackgroundCallStore.StoredCall,
    approvalId: Approval.ApprovalId,
    payload: typeof BackgroundCalls.DeferredPayload.cases.Upstream.Type,
  ) {
    if (call.organizationId === null || call.resourceId === null) {
      yield* backgroundCalls.settle({
        callId: call.id,
        status: "failed",
        error: "Upstream background call is missing its organization or server resource",
      });
      return;
    }
    const claimed = yield* store.claimForExecution({
      id: call.id,
      ownerInstanceId: backgroundCalls.instanceId,
      leaseExpiresAt: yield* laterDate(BackgroundCalls.leaseDuration),
    });
    if (!claimed) {
      return;
    }
    const used = yield* approvals.use(approvalId);
    if (!used) {
      yield* backgroundCalls.settle({
        callId: call.id,
        status: "expired",
        error: "The approval was already used or expired before the call could run",
      });
      return;
    }
    const client = yield* clientStore.find({ userId: call.userId, clientId: call.clientId });
    const clientName = Option.match(client, { onNone: () => call.clientId, onSome: (found) => found.name });
    const organizationId = call.organizationId;
    const resourceId = call.resourceId;
    const connection = call.connectionName ?? Resource.defaultConnection;
    yield* backgroundCalls.forkClaimedExecution(
      call.id,
      upstreamTools
        .executeApproved({
          organizationId,
          userId: call.userId,
          client: { id: call.clientId, name: clientName },
          resourceId,
          connection,
          tool: call.tool,
          args: payload.args,
          agent: payload.agent,
          label: payload.label,
          policies: payload.policies,
        })
        .pipe(Unexpected.orDie),
    );
  });

  const executeManagement = Effect.fn("BackgroundCallWorker.executeManagement")(function* (
    call: BackgroundCallStore.StoredCall,
    approvalId: Approval.ApprovalId,
    payload: typeof BackgroundCalls.DeferredPayload.cases.Management.Type,
  ) {
    if (call.organizationId === null) {
      yield* backgroundCalls.settle({
        callId: call.id,
        status: "failed",
        error: "Management background call is missing its organization",
      });
      return;
    }
    const claimed = yield* store.claimForExecution({
      id: call.id,
      ownerInstanceId: backgroundCalls.instanceId,
      leaseExpiresAt: yield* laterDate(BackgroundCalls.leaseDuration),
    });
    if (!claimed) {
      return;
    }
    const used = yield* approvals.use(approvalId);
    if (!used) {
      yield* backgroundCalls.settle({
        callId: call.id,
        status: "expired",
        error: "The approval was already used or expired before the call could run",
      });
      return;
    }
    const organizationId = call.organizationId;
    yield* backgroundCalls.forkClaimedExecution(
      call.id,
      Effect.gen(function* () {
        const user = yield* authStore.user(call.userId);
        const membership = yield* authStore.membershipIn({ userId: call.userId, organizationId });
        const client = yield* clientStore.find({ userId: call.userId, clientId: call.clientId });
        const key = yield* contexts.keyOfId(call.contextId);
        if (Option.isNone(user) || Option.isNone(membership) || Option.isNone(client) || Option.isNone(key)) {
          return yield* McpError.toolError(
            call.tool,
            "The user, organization membership, client, or session is no longer valid",
          );
        }
        if (!client.value.manage) {
          return yield* McpError.toolError(call.tool, "This client no longer has permission to manage agx hub");
        }
        const kept = yield* contexts.get(key.value);
        const context = Selection.Context.guards.None(kept.context) ? payload.headersContext : kept.context;
        const harness = payload.headersHarness ?? kept.harness;
        const tags = SelectionEngine.contextTags(
          client.value,
          harness,
          ...[kept.tags, payload.headersTags].map(ContextTag.withoutReserved),
          payload.headersHarnessDefinition === null
            ? []
            : [ContextTag.harnessDefinition(payload.headersHarnessDefinition)],
        );
        const selection = yield* configuration.resolve(
          organizationId,
          call.userId,
          client.value,
          context,
          tags,
          kept.grants.resources,
        );
        const credential: HarnessAuth.HarnessCredential =
          key.value.apiTokenId !== null
            ? HarnessAuth.HarnessCredential.cases.ApiToken.make({
                tokenId: Client.ApiTokenId.make(key.value.apiTokenId),
              })
            : HarnessAuth.HarnessCredential.cases.OAuth.make({
                oauthClientId: key.value.oauthClientId ?? "",
                oauthClientName: null,
              });
        const caller: McpManagement.Caller = {
          principal: {
            user: user.value,
            organization: membership.value,
            client: {
              id: client.value.id,
              slug: client.value.slug,
              name: client.value.name,
              tags: client.value.tags,
              toolLoading: client.value.toolLoading,
              manage: client.value.manage,
            },
            credential,
          },
          member: { userId: call.userId, membership: membership.value },
          key: key.value,
          agent: payload.agent,
          selection,
          headers: {
            context: payload.headersContext,
            tags: payload.headersTags,
            harness: payload.headersHarness,
            harnessDefinition: payload.headersHarnessDefinition,
          },
        };
        return yield* mcpManagement.executeApproved(caller, call.tool, payload.args);
      }).pipe(Unexpected.orDie),
    );
  });

  const handleApproval = Effect.fn("BackgroundCallWorker.handleApproval")(function* (approvalId: Approval.ApprovalId) {
    const pending = yield* store.findPendingByApproval(approvalId);
    if (pending.length === 0) {
      return;
    }
    const foundState = yield* approvals.findState(approvalId);
    if (Option.isNone(foundState)) {
      for (const call of pending) {
        yield* backgroundCalls.settle({
          callId: call.id,
          status: "expired",
          error: BackgroundCalls.expiredErrorMessage,
        });
      }
      return;
    }
    const state = foundState.value;
    if (state.status === "pending") {
      return;
    }
    if (state.status === "denied") {
      for (const call of pending) {
        yield* backgroundCalls.settle({
          callId: call.id,
          status: "denied",
          error: `The user denied the call of ${call.tool}`,
        });
      }
      return;
    }
    if (state.status === "used") {
      for (const call of pending) {
        yield* backgroundCalls.settle({
          callId: call.id,
          status: "expired",
          error: BackgroundCalls.approvalUsedErrorMessage,
        });
      }
      return;
    }
    for (const call of pending) {
      if (call.sealedPayload === null) {
        yield* backgroundCalls.settle({
          callId: call.id,
          status: "failed",
          error: "Background call payload is missing",
        });
        continue;
      }
      const payload = yield* backgroundCalls.openPayload(call.id, call.sealedPayload);
      yield* BackgroundCalls.DeferredPayload.match(payload, {
        Upstream: (upstream) => executeUpstream(call, approvalId, upstream),
        Management: (management) => executeManagement(call, approvalId, management),
        Access: (access) => {
          const kind = state.granted;
          if (kind !== "session" && kind !== "hours" && kind !== "always") {
            return Effect.void;
          }
          const how = grantedFor(kind, null, access.place);
          return backgroundCalls
            .settle({
              callId: call.id,
              status: "completed",
              result: {
                content: [McpSchema.text(grantedMessage(access.resourceName, access.resourceKind, access.served, how))],
              },
            })
            .pipe(Effect.asVoid);
        },
      });
    }
  });

  const reconcile = Effect.gen(function* () {
    // Handle decided approvals before expiring overdue rows so an approval decided near expiry is never lost.
    const decided = yield* store.findPendingWithDecidedApproval;
    for (const row of decided) {
      yield* handleApproval(row.approvalId);
    }
    yield* backgroundCalls.sweepOnce;
  });

  // Subscribe before startup reconciliation so no `ApprovalDecided` event in between is missed.
  const subscription = yield* events.subscribe;
  yield* PubSub.take(subscription).pipe(
    Effect.flatMap((event) => {
      if (EventBus.Event.guards.ApprovalDecided(event)) {
        const approvalId = decodeApprovalId(event.approvalId);
        return Option.match(approvalId, {
          onNone: () => Effect.void,
          onSome: (id) =>
            handleApproval(id).pipe(
              Effect.catchCause((cause) => Effect.logWarning("Could not execute approved background call", cause)),
            ),
        });
      }
      if (EventBus.Event.guards.Resync(event)) {
        return reconcile.pipe(
          Effect.catchCause((cause) => Effect.logWarning("Could not reconcile background calls on resync", cause)),
        );
      }
      return Effect.void;
    }),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* reconcile.pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not reconcile background calls on startup", cause)),
  );

  return BackgroundCallWorker.of({ handleApproval, reconcile });
});

export const BackgroundCallWorkerLive: Layer.Layer<
  BackgroundCallWorker,
  never,
  | BackgroundCallStore.BackgroundCallStore
  | BackgroundCalls.BackgroundCalls
  | Approvals.Approvals
  | UpstreamTools.UpstreamTools
  | McpManagement.McpManagement
  | Configuration.Configuration
  | McpContexts.McpContexts
  | AuthStore
  | ClientStore
  | EventBus.EventBus
> = Layer.effect(BackgroundCallWorker, makeBackgroundCallWorker());

/**
 * Production periodic sweeper (every `AGX_HUB_BACKGROUND_SWEEP_INTERVAL`, default 30 seconds; `0 seconds` disables)
 * that catches expired leases, overdue approvals, and missed events across replicas.
 */
export const BackgroundCallSweeperLive: Layer.Layer<never, Config.ConfigError, BackgroundCallWorker> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const interval = yield* Config.Duration("AGX_HUB_BACKGROUND_SWEEP_INTERVAL").pipe(
        Config.withDefault(Duration.seconds(30)),
      );
      if (Duration.isZero(interval)) {
        return;
      }
      const worker = yield* BackgroundCallWorker;
      yield* worker.reconcile.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Background call sweep failed", cause)),
        Effect.repeat(Schedule.spaced(interval)),
        Effect.forkScoped,
      );
    }),
  );
