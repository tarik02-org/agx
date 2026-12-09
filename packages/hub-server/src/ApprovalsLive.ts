import * as Approval from "@agx-hub/domain/Approval";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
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
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Encryption from "./Encryption.ts";
import * as EventBus from "./EventBus.ts";
import * as RandomId from "./RandomId.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as McpContexts from "./McpContexts.ts";
import type * as AuditLog from "./AuditLog.ts";
import type * as MemberAccess from "./MemberAccess.ts";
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
const PlaceJson = Schema.fromJsonString(Rule.Conditions);
const approvalRecord = (id: string) => `approval:${id}`;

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

export const makeApprovals = Effect.fn("makeApprovals")(function* () {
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

export const ApprovalsLive: Layer.Layer<
  Approvals,
  never,
  SqlClient.SqlClient | Encryption.Encryption | EventBus.EventBus | ServerConfig.ServerConfig
> = Layer.effect(Approvals, makeApprovals()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(Digest.layerWebCrypto),
);
