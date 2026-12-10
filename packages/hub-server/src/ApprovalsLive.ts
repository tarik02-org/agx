import * as Approval from "@agx-hub/domain/Approval";
import * as Session from "@agx-hub/domain/Session";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Encryption from "./Encryption.ts";
import * as EventBus from "./EventBus.ts";
import * as RandomId from "./RandomId.ts";
import * as ServerConfig from "./ServerConfig.ts";
import type * as McpContexts from "./McpContexts.ts";
import type * as AuditLog from "./AuditLog.ts";
import type * as MemberAccess from "./MemberAccess.ts";
import { ApprovalStore } from "./ApprovalStore.ts";
import type { Stored } from "./ApprovalStore.ts";
import { Approvals, Check, approvedMillis, argumentsHash, preview, previewChars } from "./Approvals.ts";
import type { AccessRequest, Decided, Failure, Settled } from "./Approvals.ts";

/** How long a request for approval waits for a decision. */
export const pendingMillis = 15 * 60 * 1000;
/** How long an access request waits for a decision: the user may only see it later, on the Approvals page. */
export const accessPendingMillis = 24 * 60 * 60 * 1000;

/**
 * How often a call waiting for a decision tells the client it still waits (progress), and reads the approval again in
 * case the event of its decision was lost.
 */
export const waitTickMillis = 10_000;

const PreviewJson = Schema.fromJsonString(Approval.ArgumentsPreview);
const encodePreviewJson = Schema.encodeEffect(PreviewJson);
const decodePreviewJson = Schema.decodeUnknownEffect(PreviewJson);
const approvalRecord = (id: string) => `approval:${id}`;

const later = (from: DateTime.Utc, milliseconds: number) => DateTime.toDateUtc(DateTime.add(from, { milliseconds }));

const toApproval = (now: DateTime.Utc, row: Stored, args: Approval.ArgumentsPreview | null): Approval.Approval => ({
  id: row.id,
  kind: row.kind,
  client: { id: row.clientId, name: row.clientName },
  resourceId: row.resourceId,
  serverName: row.serverName,
  tool: row.tool,
  arguments: args,
  connection: row.connection,
  reason: row.reason,
  place: row.place,
  // An approved access request is done when decided; only a call's approval runs out unused.
  status:
    (row.status === "pending" || (row.status === "approved" && row.kind === "call")) &&
    DateTime.isLessThanOrEqualTo(row.expiresAt, now)
      ? "expired"
      : row.status,
  callStatus: row.callStatus,
  grant: row.granted,
  createdAt: row.createdAt,
  decidedAt: row.decidedAt,
  expiresAt: row.expiresAt,
});

export const makeApprovals = Effect.fn("makeApprovals")(function* () {
  const store = yield* ApprovalStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const encryption = yield* Encryption.Encryption;
  const events = yield* EventBus.EventBus;
  const { backgroundAfter } = yield* ServerConfig.ServerConfig;

  /** Seals a preview under its approval's ID. */
  const seal = (id: string, shown: Approval.ArgumentsPreview) =>
    Effect.flatMap(encodePreviewJson(shown), (json) => encryption.encryptString(json, approvalRecord(id)));

  /** The preview a row keeps; a ciphertext that does not open under its row's ID fails as for credentials. */
  const unseal = (row: Stored) =>
    row.sealedArguments === null
      ? Effect.succeed(null)
      : encryption.decryptString(row.sealedArguments, approvalRecord(row.id)).pipe(Effect.flatMap(decodePreviewJson));

  const now = Effect.map(Clock.currentTimeMillis, (millis) => DateTime.toUtc(DateTime.makeUnsafe(millis)));

  const check = Effect.fn("Approvals.check")(function* (
    call: AuditLog.Call & { readonly client: AuditLog.CallClient },
    args: McpSchema.ToolArguments,
    contextId: McpContexts.ContextId | null,
  ) {
    const at = yield* now;
    const hash = yield* argumentsHash(call.resourceId, call.tool, args).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
    const key = {
      organizationId: call.organizationId,
      userId: call.userId,
      clientId: call.client.id,
      resourceId: call.resourceId,
      tool: call.tool,
      argumentsHash: hash,
      now: DateTime.toDateUtc(at),
    };
    const used = yield* store.useApprovedCall(key);
    if (Option.isSome(used)) {
      // Notify any pending background call linked to this approval that another call consumed it.
      yield* events.publish(EventBus.Event.cases.ApprovalDecided.make({ approvalId: used.value }));
      return Check.cases.Approved.make({ approvalId: used.value });
    }
    const pending = yield* store.findPendingCall(key);
    if (Option.isSome(pending)) {
      return Check.cases.Pending.make({ approvalId: pending.value });
    }
    const id = yield* RandomId.make("apv_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const sealed = yield* seal(id, yield* preview(args, previewChars));
    const approvalId = yield* store.upsertPendingCall({
      ...key,
      id,
      sealedArguments: sealed,
      contextId,
      expiresAt: later(at, pendingMillis),
    });
    return Check.cases.Pending.make({ approvalId });
  });

  const requestAccess = Effect.fn("Approvals.requestAccess")(function* (request: AccessRequest) {
    const at = yield* now;
    const key = {
      organizationId: request.organizationId,
      userId: request.userId,
      contextId: request.contextId,
      resourceId: request.resourceId,
      connection: request.connection,
      now: DateTime.toDateUtc(at),
    };
    const pending = yield* store.findPendingAccess(key);
    if (Option.isSome(pending)) {
      return pending.value;
    }
    const id = yield* RandomId.make("apv_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    return yield* store.upsertPendingAccess({
      ...key,
      id,
      clientId: request.clientId,
      reason: request.reason,
      place: request.place,
      expiresAt: later(at, accessPendingMillis),
    });
  });

  const shown = (at: DateTime.Utc) => (row: Stored) => Effect.map(unseal(row), (args) => toApproval(at, row, args));

  const list = Effect.fn("Approvals.list")(function* (member: MemberAccess.Member) {
    const rows = yield* store.list({ organizationId: member.membership.id, userId: member.userId });
    return yield* Effect.forEach(rows, shown(yield* now));
  });

  const decide = Effect.fn("Approvals.decide")(function* (
    member: MemberAccess.Member,
    approvalId: Approval.ApprovalId,
    decision: Approval.Decision,
  ) {
    const at = yield* now;
    const found = yield* store.find({ userId: member.userId, approvalId });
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
      if (grant === "session" && row.resourceId === null) {
        return yield* new Session.InvalidRequest({ message: "Changes to agx hub are allowed one at a time" });
      }
    }
    const changed = yield* store.decide({
      approvalId,
      status: grant === null ? "denied" : "approved",
      granted: grant,
      decidedAt: DateTime.toDateUtc(at),
      expiresAt:
        grant !== null && row.kind === "call" ? later(at, approvedMillis) : DateTime.toDateUtc(approval.expiresAt),
    });
    if (!changed) {
      return yield* new Session.InvalidRequest({ message: "This approval was decided already" });
    }
    const updated = yield* store.find({ userId: member.userId, approvalId });
    if (Option.isNone(updated)) {
      return yield* new Approval.ApprovalNotFound({ approvalId });
    }
    const decided: Decided = {
      approval: yield* shown(at)(updated.value),
      contextId: row.contextId,
      hours: grant === "hours" ? (decision.hours ?? null) : null,
    };
    return decided;
  });

  /** Where an approval stands for a call waiting on it: `None` while it is pending and valid. */
  const settled = Effect.fn("Approvals.settled")(function* (approvalId: Approval.ApprovalId) {
    const found = yield* store.findState(approvalId);
    if (Option.isNone(found)) {
      // Gone with what it belonged to (a deleted client, say): nothing to wait for.
      return Option.some<Settled>({ status: "expired", grant: null });
    }
    const row = found.value;
    const runOut = DateTime.isLessThanOrEqualTo(row.expiresAt, yield* now);
    if (row.status === "pending") {
      return runOut ? Option.some<Settled>({ status: "expired", grant: null }) : Option.none();
    }
    const status = row.status === "approved" && row.kind === "call" && runOut ? "expired" : row.status;
    return Option.some<Settled>({ status, grant: row.granted });
  });

  const awaitDecision = Effect.fn("Approvals.awaitDecision")(function* (
    approvalId: Approval.ApprovalId,
    tick: Effect.Effect<void>,
    maxWait: Duration.Duration = backgroundAfter,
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
    return yield* Effect.timeoutOption(loop, maxWait);
  }, Effect.scoped);

  const findState = Effect.fn("Approvals.findState")(function* (approvalId: Approval.ApprovalId) {
    return yield* store.findState(approvalId);
  });

  const use = Effect.fn("Approvals.use")(function* (approvalId: Approval.ApprovalId) {
    const used = yield* store.use({ approvalId, now: DateTime.toDateUtc(yield* now) });
    if (used) {
      yield* events.publish(EventBus.Event.cases.ApprovalDecided.make({ approvalId }));
    }
    return used;
  });

  return Approvals.of({
    check,
    requestAccess,
    list,
    decide,
    backgroundAfter,
    awaitDecision,
    findState,
    use,
  });
});

export const ApprovalsLive: Layer.Layer<
  Approvals,
  never,
  ApprovalStore | Encryption.Encryption | EventBus.EventBus | ServerConfig.ServerConfig
> = Layer.effect(Approvals, makeApprovals()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(Digest.layerWebCrypto),
);
