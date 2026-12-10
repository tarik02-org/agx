import * as Approval from "@agx-hub/domain/Approval";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import * as McpContexts from "./McpContexts.ts";
import { ApprovalStore } from "./ApprovalStore.ts";
import type { AccessKey, CallKey, Decision, PendingAccess, PendingCall, State, Stored } from "./ApprovalStore.ts";

const encodePlaceJson = Schema.encodeEffect(Schema.fromJsonString(Rule.Conditions));

const Status = Schema.Literals(["pending", "approved", "denied", "used"]);

const ApprovalRow = Schema.Struct({
  id: Approval.ApprovalId,
  kind: Approval.ApprovalKind,
  client_id: Client.ClientId,
  client_name: Schema.String,
  resource_id: Schema.NullOr(Resource.ResourceId),
  server_name: Schema.String,
  tool: Schema.String,
  sealed_arguments: Schema.NullOr(Schema.Uint8Array),
  status: Status,
  call_status: Schema.NullOr(Approval.CallExecutionStatus),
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

const toStored = (row: ApprovalRow): Stored => ({
  id: row.id,
  kind: row.kind,
  clientId: row.client_id,
  clientName: row.client_name,
  resourceId: row.resource_id,
  serverName: row.server_name,
  tool: row.tool,
  sealedArguments: row.sealed_arguments,
  status: row.status,
  callStatus: row.call_status,
  connection: row.connection_name,
  reason: row.reason,
  place: row.place,
  contextId: row.context_id,
  granted: row.granted,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
  expiresAt: row.expires_at,
});

const StateRow = Schema.Struct({
  kind: Approval.ApprovalKind,
  status: Status,
  granted: Schema.NullOr(Approval.GrantKind),
  expires_at: Schema.DateTimeUtcFromDate,
});

const IdRow = Schema.Struct({ id: Approval.ApprovalId });
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(IdRow));

/** The ID of the first row, if any. */
const first = (rows: ReadonlyArray<typeof IdRow.Type>) => Option.map(Option.fromNullishOr(rows[0]), (row) => row.id);

export const makeApprovalStore = Effect.fn("makeApprovalStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const selectApprovals = sql`
    SELECT a.id, a.kind, a.client_id, m.name AS client_name, a.resource_id, coalesce(r.name, 'agx hub') AS server_name,
           a.tool, a.sealed_arguments, a.status, a.connection_name, a.reason, a.place, a.context_id, a.granted,
           a.created_at, a.decided_at, a.expires_at, bc.call_status
    FROM approvals a
    JOIN clients m ON m.id = a.client_id
    LEFT JOIN resources r ON r.organization_id = a.organization_id AND r.id = a.resource_id
    LEFT JOIN LATERAL (
      SELECT status AS call_status
      FROM background_calls
      WHERE approval_id = a.id AND status IN ('running', 'completed', 'failed')
      ORDER BY started_at DESC
      LIMIT 1
    ) bc ON true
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
  const list = Effect.fn("ApprovalStore.list")(function* (owner: {
    readonly organizationId: Session.OrganizationId;
    readonly userId: Session.UserId;
  }) {
    return (yield* findApprovals(owner)).map(toStored);
  }, Database.failsAs("ApprovalStore.list"));

  const findApproval = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, approvalId: Schema.String }),
    Result: ApprovalRow,
    execute: ({ userId, approvalId }) => sql`${selectApprovals} WHERE a.user_id = ${userId} AND a.id = ${approvalId}`,
  });
  const find = Effect.fn("ApprovalStore.find")(function* (approval: {
    readonly userId: Session.UserId;
    readonly approvalId: string;
  }) {
    return Option.map(yield* findApproval(approval), toStored);
  }, Database.failsAs("ApprovalStore.find"));

  const useApprovedCall = Effect.fn("ApprovalStore.useApprovedCall")(function* (call: CallKey) {
    const used = yield* decodeIds(
      yield* sql`
        UPDATE approvals SET status = 'used'
        WHERE id = (
          SELECT id FROM approvals a
          WHERE user_id = ${call.userId} AND client_id = ${call.clientId} AND organization_id = ${call.organizationId}
            AND resource_id IS NOT DISTINCT FROM ${call.resourceId} AND tool = ${call.tool}
            AND arguments_hash = ${call.argumentsHash}
            AND kind = 'call' AND status = 'approved' AND expires_at > ${call.now}
          ORDER BY decided_at DESC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id
      `,
    );
    return first(used);
  }, Database.failsAs("ApprovalStore.useApprovedCall"));

  const findPendingCall = Effect.fn("ApprovalStore.findPendingCall")(function* (call: CallKey) {
    const pending = yield* decodeIds(
      yield* sql`
        SELECT id FROM approvals a
        WHERE user_id = ${call.userId} AND client_id = ${call.clientId} AND organization_id = ${call.organizationId}
          AND coalesce(resource_id, '') = coalesce(${call.resourceId}, '') AND tool = ${call.tool}
          AND arguments_hash = ${call.argumentsHash} AND kind = 'call' AND status = 'pending'
          AND expires_at > ${call.now}
        ORDER BY created_at DESC
        LIMIT 1
      `,
    );
    return first(pending);
  }, Database.failsAs("ApprovalStore.findPendingCall"));

  const upsertPendingCall = Effect.fn("ApprovalStore.upsertPendingCall")(function* (call: PendingCall) {
    // One pending approval per call (`approvals_pending_call`): a concurrent check that wrote it first wins, and
    // an expired one is renewed. Its preview stays sealed under its own ID, so it keeps its arguments, the same ones.
    const inserted = yield* decodeIds(
      yield* sql`
        INSERT INTO approvals
          (id, kind, organization_id, user_id, client_id, resource_id, tool, arguments_hash, sealed_arguments,
           status, context_id, created_at, expires_at)
        VALUES (${call.id}, 'call', ${call.organizationId}, ${call.userId}, ${call.clientId}, ${call.resourceId},
                ${call.tool}, ${call.argumentsHash}, ${call.sealedArguments}, 'pending', ${call.contextId}, ${call.now},
                ${call.expiresAt})
        ON CONFLICT (organization_id, user_id, client_id, resource_id, tool, arguments_hash)
          WHERE kind = 'call' AND status = 'pending'
        DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at,
                      context_id = excluded.context_id
        RETURNING id
      `,
    );
    const id = first(inserted);
    if (Option.isNone(id)) {
      return yield* Effect.die("An approval insert answered no row");
    }
    return id.value;
  }, Database.failsAs("ApprovalStore.upsertPendingCall"));

  const findPendingAccess = Effect.fn("ApprovalStore.findPendingAccess")(function* (access: AccessKey) {
    const pending = yield* decodeIds(
      yield* sql`
        SELECT id FROM approvals a
        WHERE user_id = ${access.userId} AND organization_id = ${access.organizationId} AND kind = 'access'
          AND context_id = ${access.contextId} AND resource_id = ${access.resourceId}
          AND connection_name = ${access.connection} AND status = 'pending' AND expires_at > ${access.now}
        ORDER BY created_at DESC
        LIMIT 1
      `,
    );
    return first(pending);
  }, Database.failsAs("ApprovalStore.findPendingAccess"));

  const upsertPendingAccess = Effect.fn("ApprovalStore.upsertPendingAccess")(function* (access: PendingAccess) {
    const place = yield* encodePlaceJson(access.place);
    // One pending request per session and resource (`approvals_pending_access`), as for calls.
    const inserted = yield* decodeIds(
      yield* sql`
        INSERT INTO approvals
          (id, kind, organization_id, user_id, client_id, resource_id, connection_name, tool, arguments_hash, reason,
           place, status, context_id, created_at, expires_at)
        VALUES (${access.id}, 'access', ${access.organizationId}, ${access.userId}, ${access.clientId},
                ${access.resourceId}, ${access.connection}, '', '', ${access.reason}, ${place}::jsonb, 'pending',
                ${access.contextId}, ${access.now}, ${access.expiresAt})
        ON CONFLICT (organization_id, user_id, context_id, resource_id, connection_name)
          WHERE kind = 'access' AND status = 'pending'
        DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at, reason = excluded.reason,
                      place = excluded.place, client_id = excluded.client_id
        RETURNING id
      `,
    );
    const id = first(inserted);
    if (Option.isNone(id)) {
      return yield* Effect.die("An access request insert answered no row");
    }
    return id.value;
  }, Database.failsAs("ApprovalStore.upsertPendingAccess"));

  const decide = Effect.fn("ApprovalStore.decide")(function* (decision: Decision) {
    // Only the decision that finds it pending counts: another one in between would otherwise grant it twice.
    const changed = yield* decodeIds(
      yield* sql`
        UPDATE approvals
        SET status = ${decision.status}, granted = ${decision.granted}, decided_at = ${decision.decidedAt},
            expires_at = ${decision.expiresAt}
        WHERE id = ${decision.approvalId} AND status = 'pending'
        RETURNING id
      `,
    );
    return changed.length > 0;
  }, Database.failsAs("ApprovalStore.decide"));

  const findStateRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ approvalId: Schema.String }),
    Result: StateRow,
    execute: ({ approvalId }) => sql`
      SELECT a.kind, a.status, a.granted, a.expires_at FROM approvals a WHERE a.id = ${approvalId}
    `,
  });
  const findState = Effect.fn("ApprovalStore.findState")(function* (approvalId: Approval.ApprovalId) {
    return Option.map(yield* findStateRow({ approvalId }), (row): State => ({
      kind: row.kind,
      status: row.status,
      granted: row.granted,
      expiresAt: row.expires_at,
    }));
  }, Database.failsAs("ApprovalStore.findState"));

  const use = Effect.fn("ApprovalStore.use")(function* (approval: {
    readonly approvalId: Approval.ApprovalId;
    readonly now: Date;
  }) {
    const used = yield* decodeIds(
      yield* sql`
        UPDATE approvals SET status = 'used'
        WHERE id = ${approval.approvalId} AND kind = 'call' AND status = 'approved' AND expires_at > ${approval.now}
        RETURNING id
      `,
    );
    return used.length > 0;
  }, Database.failsAs("ApprovalStore.use"));

  const deleteSettledRows = SqlSchema.findAll({
    Request: Schema.Date,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (before) => sql`
      DELETE FROM approvals
      WHERE (status IN ('used', 'denied') AND coalesce(decided_at, created_at) < ${before}) OR expires_at < ${before}
      RETURNING id
    `,
  });
  const deleteSettled = Effect.fn("ApprovalStore.deleteSettled")(function* (before: Date) {
    return (yield* deleteSettledRows(before)).length;
  }, Database.failsAs("ApprovalStore.deleteSettled"));

  return ApprovalStore.of({
    list,
    find,
    useApprovedCall,
    findPendingCall,
    upsertPendingCall,
    findPendingAccess,
    upsertPendingAccess,
    decide,
    findState,
    use,
    deleteSettled,
  });
});

export const ApprovalStoreLive = Layer.effect(ApprovalStore, makeApprovalStore());
