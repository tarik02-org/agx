import * as Approval from "@agx-hub/domain/Approval";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import * as McpContexts from "./McpContexts.ts";
import { BackgroundCallStore, CallId, CallKind, CallStatus, DeliveryStatus, WatchId } from "./BackgroundCallStore.ts";
import type {
  BoundedInsertOutcome,
  BoundedPendingOutcome,
  InsertRunning,
  InsertWatch,
  SettleCall,
  StoredCall,
  StoredWatch,
  TransitionToPendingApproval,
  UpsertPendingApproval,
} from "./BackgroundCallStore.ts";

const CallRow = Schema.Struct({
  id: CallId,
  organization_id: Schema.NullOr(Session.OrganizationId),
  user_id: Session.UserId,
  client_id: Client.ClientId,
  context_id: McpContexts.ContextId,
  approval_id: Schema.NullOr(Approval.ApprovalId),
  kind: CallKind,
  server: Schema.String,
  resource_id: Schema.NullOr(Resource.ResourceId),
  connection_name: Schema.NullOr(Resource.ConnectionName),
  tool: Schema.String,
  status: CallStatus,
  sealed_payload: Schema.NullOr(Schema.Uint8Array),
  sealed_result: Schema.NullOr(Schema.Uint8Array),
  error_message: Schema.NullOr(Schema.String),
  owner_instance_id: Schema.NullOr(Schema.String),
  lease_expires_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  expires_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  started_at: Schema.DateTimeUtcFromDate,
  settled_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
});
type CallRow = typeof CallRow.Type;

const toStoredCall = (row: CallRow): StoredCall => ({
  id: row.id,
  organizationId: row.organization_id,
  userId: row.user_id,
  clientId: row.client_id,
  contextId: row.context_id,
  approvalId: row.approval_id,
  kind: row.kind,
  server: row.server,
  resourceId: row.resource_id,
  connectionName: row.connection_name,
  tool: row.tool,
  status: row.status,
  sealedPayload: row.sealed_payload,
  sealedResult: row.sealed_result,
  errorMessage: row.error_message,
  ownerInstanceId: row.owner_instance_id,
  leaseExpiresAt: row.lease_expires_at,
  expiresAt: row.expires_at,
  startedAt: row.started_at,
  settledAt: row.settled_at,
});

const WatchRow = Schema.Struct({
  id: WatchId,
  call_id: CallId,
  callback_url: Schema.String,
  sealed_secret: Schema.NullOr(Schema.Uint8Array),
  delivery_status: DeliveryStatus,
  attempts: Schema.Int,
  last_status_code: Schema.NullOr(Schema.Int),
  last_error: Schema.NullOr(Schema.String),
  next_attempt_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  delivered_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  created_at: Schema.DateTimeUtcFromDate,
});
type WatchRow = typeof WatchRow.Type;

const toStoredWatch = (row: WatchRow): StoredWatch => ({
  id: row.id,
  callId: row.call_id,
  callbackUrl: row.callback_url,
  sealedSecret: row.sealed_secret,
  deliveryStatus: row.delivery_status,
  attempts: row.attempts,
  lastStatusCode: row.last_status_code,
  lastError: row.last_error,
  nextAttemptAt: row.next_attempt_at,
  deliveredAt: row.delivered_at,
  createdAt: row.created_at,
});

const decodeCallIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: CallId })));
const decodeCount = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.FiniteFromString })));
const decodeCalls = Schema.decodeUnknownEffect(Schema.Array(CallRow));
const decodeWatches = Schema.decodeUnknownEffect(Schema.Array(WatchRow));
const decodePendingDecided = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ call_id: CallId, approval_id: Approval.ApprovalId })),
);

export const makeBackgroundCallStore = Effect.fn("makeBackgroundCallStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const selectCalls = sql`
    SELECT id, organization_id, user_id, client_id, context_id, approval_id, kind, server, resource_id,
           connection_name, tool, status, sealed_payload, sealed_result, error_message, owner_instance_id,
           lease_expires_at, expires_at, started_at, settled_at
    FROM background_calls
  `;

  const selectWatches = sql`
    SELECT id, call_id, callback_url, sealed_secret, delivery_status, attempts, last_status_code, last_error,
           next_attempt_at, delivered_at, created_at
    FROM background_call_watches
  `;

  const insertRunning = Effect.fn("BackgroundCallStore.insertRunning")(function* (call: InsertRunning) {
    yield* sql`
      INSERT INTO background_calls
        (id, organization_id, user_id, client_id, context_id, kind, server, resource_id, connection_name, tool,
         status, owner_instance_id, lease_expires_at, started_at)
      VALUES (${call.id}, ${call.organizationId}, ${call.userId}, ${call.clientId}, ${call.contextId}, ${call.kind},
              ${call.server}, ${call.resourceId}, ${call.connectionName}, ${call.tool}, 'running',
              ${call.ownerInstanceId}, ${call.leaseExpiresAt}, ${call.startedAt})
    `;
  }, Database.failsAs("BackgroundCallStore.insertRunning"));

  const insertRunningBounded = Effect.fn("BackgroundCallStore.insertRunningBounded")(function* (
    call: InsertRunning & { readonly maxPerSession: number; readonly maxPerUser: number },
  ): Effect.fn.Return<BoundedInsertOutcome, Database.DatabaseError> {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Serialize concurrent inserts per user so MVCC snapshots cannot overshoot session or user caps.
          yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`bg_calls:${call.userId}`}))`;
          const sessionRows = yield* decodeCount(
            yield* sql`
              SELECT count(*)::text AS count
              FROM background_calls
              WHERE user_id = ${call.userId} AND context_id = ${call.contextId}
                AND status IN ('running', 'pending_approval')
            `,
          );
          if ((sessionRows[0]?.count ?? 0) >= call.maxPerSession) {
            return "session_limit" as const;
          }
          const userRows = yield* decodeCount(
            yield* sql`
              SELECT count(*)::text AS count
              FROM background_calls
              WHERE user_id = ${call.userId} AND status IN ('running', 'pending_approval')
            `,
          );
          if ((userRows[0]?.count ?? 0) >= call.maxPerUser) {
            return "user_limit" as const;
          }
          yield* sql`
            INSERT INTO background_calls
              (id, organization_id, user_id, client_id, context_id, kind, server, resource_id, connection_name, tool,
               status, owner_instance_id, lease_expires_at, started_at)
            VALUES (${call.id}, ${call.organizationId}, ${call.userId}, ${call.clientId}, ${call.contextId},
                    ${call.kind}, ${call.server}, ${call.resourceId}, ${call.connectionName}, ${call.tool}, 'running',
                    ${call.ownerInstanceId}, ${call.leaseExpiresAt}, ${call.startedAt})
          `;
          return "inserted" as const;
        }),
      )
      .pipe(Database.failsAs("BackgroundCallStore.insertRunningBounded"));
  });

  const upsertPendingApproval = Effect.fn("BackgroundCallStore.upsertPendingApproval")(function* (
    call: UpsertPendingApproval,
  ) {
    const rows = yield* decodeCallIds(
      yield* sql`
        INSERT INTO background_calls
          (id, organization_id, user_id, client_id, context_id, approval_id, kind, server, resource_id,
           connection_name, tool, status, sealed_payload, expires_at, started_at)
        VALUES (${call.id}, ${call.organizationId}, ${call.userId}, ${call.clientId}, ${call.contextId},
                ${call.approvalId}, ${call.kind}, ${call.server}, ${call.resourceId}, ${call.connectionName},
                ${call.tool}, 'pending_approval', ${call.sealedPayload}, ${call.expiresAt}, ${call.startedAt})
        ON CONFLICT (context_id, approval_id) WHERE approval_id IS NOT NULL AND status = 'pending_approval'
        DO UPDATE SET expires_at = excluded.expires_at
        RETURNING id
      `,
    );
    const [inserted] = rows;
    if (inserted === undefined) {
      return yield* Effect.die("A background call insert answered no row");
    }
    return inserted.id;
  }, Database.failsAs("BackgroundCallStore.upsertPendingApproval"));

  const upsertPendingApprovalBounded = Effect.fn("BackgroundCallStore.upsertPendingApprovalBounded")(function* (
    call: UpsertPendingApproval & { readonly maxPerSession: number; readonly maxPerUser: number },
  ): Effect.fn.Return<BoundedPendingOutcome, Database.DatabaseError> {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`bg_calls:${call.userId}`}))`;
          const existing = yield* decodeCallIds(
            yield* sql`
              UPDATE background_calls
              SET expires_at = ${call.expiresAt}
              WHERE context_id = ${call.contextId} AND approval_id = ${call.approvalId} AND status = 'pending_approval'
              RETURNING id
            `,
          );
          if (existing[0] !== undefined) {
            return { outcome: "existing", id: existing[0].id } as const;
          }
          const sessionRows = yield* decodeCount(
            yield* sql`
              SELECT count(*)::text AS count
              FROM background_calls
              WHERE user_id = ${call.userId} AND context_id = ${call.contextId}
                AND status IN ('running', 'pending_approval')
            `,
          );
          if ((sessionRows[0]?.count ?? 0) >= call.maxPerSession) {
            return { outcome: "session_limit" } as const;
          }
          const userRows = yield* decodeCount(
            yield* sql`
              SELECT count(*)::text AS count
              FROM background_calls
              WHERE user_id = ${call.userId} AND status IN ('running', 'pending_approval')
            `,
          );
          if ((userRows[0]?.count ?? 0) >= call.maxPerUser) {
            return { outcome: "user_limit" } as const;
          }
          const rows = yield* decodeCallIds(
            yield* sql`
              INSERT INTO background_calls
                (id, organization_id, user_id, client_id, context_id, approval_id, kind, server, resource_id,
                 connection_name, tool, status, sealed_payload, expires_at, started_at)
              VALUES (${call.id}, ${call.organizationId}, ${call.userId}, ${call.clientId}, ${call.contextId},
                      ${call.approvalId}, ${call.kind}, ${call.server}, ${call.resourceId}, ${call.connectionName},
                      ${call.tool}, 'pending_approval', ${call.sealedPayload}, ${call.expiresAt}, ${call.startedAt})
              ON CONFLICT (context_id, approval_id) WHERE approval_id IS NOT NULL AND status = 'pending_approval'
              DO UPDATE SET expires_at = excluded.expires_at
              RETURNING id
            `,
          );
          const [inserted] = rows;
          if (inserted === undefined) {
            return yield* Effect.die("A background call insert answered no row");
          }
          return { outcome: "inserted", id: inserted.id } as const;
        }),
      )
      .pipe(Database.failsAs("BackgroundCallStore.upsertPendingApprovalBounded"));
  });

  const transitionRunningToPendingApproval = Effect.fn("BackgroundCallStore.transitionRunningToPendingApproval")(
    function* (update: TransitionToPendingApproval) {
      const rows = yield* decodeCallIds(
        yield* sql`
          UPDATE background_calls
          SET status = 'pending_approval',
              approval_id = ${update.approvalId},
              sealed_payload = ${update.sealedPayload},
              expires_at = ${update.expiresAt},
              owner_instance_id = NULL,
              lease_expires_at = NULL
          WHERE id = ${update.id} AND status = 'running'
          RETURNING id
        `,
      );
      return rows.length > 0;
    },
    Database.failsAs("BackgroundCallStore.transitionRunningToPendingApproval"),
  );

  const findOwnedRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: CallId, userId: Session.UserId, contextId: McpContexts.ContextId }),
    Result: CallRow,
    execute: ({ id, userId, contextId }) => sql`
      ${selectCalls} WHERE id = ${id} AND user_id = ${userId} AND context_id = ${contextId}
    `,
  });
  const findOwned = Effect.fn("BackgroundCallStore.findOwned")(function* (query: {
    readonly id: CallId;
    readonly userId: Session.UserId;
    readonly contextId: McpContexts.ContextId;
  }) {
    return Option.map(yield* findOwnedRow(query), toStoredCall);
  }, Database.failsAs("BackgroundCallStore.findOwned"));

  const findManyOwned = Effect.fn("BackgroundCallStore.findManyOwned")(function* (query: {
    readonly ids: ReadonlyArray<CallId>;
    readonly userId: Session.UserId;
    readonly contextId: McpContexts.ContextId;
  }) {
    if (query.ids.length === 0) {
      return [];
    }
    const rows = yield* decodeCalls(
      yield* sql`
        ${selectCalls}
        WHERE id IN ${sql.in(query.ids)} AND user_id = ${query.userId} AND context_id = ${query.contextId}
      `,
    );
    return rows.map(toStoredCall);
  }, Database.failsAs("BackgroundCallStore.findManyOwned"));

  const findByIdRow = SqlSchema.findOneOption({
    Request: CallId,
    Result: CallRow,
    execute: (id) => sql`${selectCalls} WHERE id = ${id}`,
  });
  const findById = Effect.fn("BackgroundCallStore.findById")(function* (id: CallId) {
    return Option.map(yield* findByIdRow(id), toStoredCall);
  }, Database.failsAs("BackgroundCallStore.findById"));

  const listOwned = Effect.fn("BackgroundCallStore.listOwned")(function* (query: {
    readonly userId: Session.UserId;
    readonly contextId: McpContexts.ContextId;
    readonly statuses?: ReadonlyArray<CallStatus> | undefined;
    readonly limit: number;
  }) {
    const statusFilter =
      query.statuses === undefined || query.statuses.length === 0
        ? sql``
        : sql`AND status IN ${sql.in(query.statuses)}`;
    const rows = yield* decodeCalls(
      yield* sql`
        ${selectCalls}
        WHERE user_id = ${query.userId} AND context_id = ${query.contextId}
        ${statusFilter}
        ORDER BY started_at DESC, id DESC
        LIMIT ${query.limit}
      `,
    );
    return rows.map(toStoredCall);
  }, Database.failsAs("BackgroundCallStore.listOwned"));

  const findPendingByApproval = Effect.fn("BackgroundCallStore.findPendingByApproval")(function* (
    approvalId: Approval.ApprovalId,
  ) {
    const rows = yield* decodeCalls(
      yield* sql`
        ${selectCalls}
        WHERE approval_id = ${approvalId} AND status = 'pending_approval'
        ORDER BY started_at ASC
      `,
    );
    return rows.map(toStoredCall);
  }, Database.failsAs("BackgroundCallStore.findPendingByApproval"));

  const findPendingByContextAndApproval = Effect.fn("BackgroundCallStore.findPendingByContextAndApproval")(
    function* (query: { readonly contextId: McpContexts.ContextId; readonly approvalId: Approval.ApprovalId }) {
      const rows = yield* decodeCallIds(
        yield* sql`
        SELECT id
        FROM background_calls
        WHERE context_id = ${query.contextId} AND approval_id = ${query.approvalId} AND status = 'pending_approval'
        LIMIT 1
      `,
      );
      return Option.fromUndefinedOr(rows[0]?.id);
    },
    Database.failsAs("BackgroundCallStore.findPendingByContextAndApproval"),
  );

  const countActiveBySession = Effect.fn("BackgroundCallStore.countActiveBySession")(function* (query: {
    readonly userId: Session.UserId;
    readonly contextId: McpContexts.ContextId;
  }) {
    const rows = yield* decodeCount(
      yield* sql`
        SELECT count(*)::text AS count
        FROM background_calls
        WHERE user_id = ${query.userId} AND context_id = ${query.contextId}
          AND status IN ('running', 'pending_approval')
      `,
    );
    return rows[0]?.count ?? 0;
  }, Database.failsAs("BackgroundCallStore.countActiveBySession"));

  const countActiveByUser = Effect.fn("BackgroundCallStore.countActiveByUser")(function* (userId: Session.UserId) {
    const rows = yield* decodeCount(
      yield* sql`
        SELECT count(*)::text AS count
        FROM background_calls
        WHERE user_id = ${userId} AND status IN ('running', 'pending_approval')
      `,
    );
    return rows[0]?.count ?? 0;
  }, Database.failsAs("BackgroundCallStore.countActiveByUser"));

  const findPendingWithDecidedApproval = Effect.gen(function* () {
    const rows = yield* decodePendingDecided(
      yield* sql`
        SELECT c.id AS call_id, c.approval_id
        FROM background_calls c
        JOIN approvals a ON a.id = c.approval_id
        WHERE c.status = 'pending_approval' AND a.status IN ('approved', 'denied', 'used')
        ORDER BY c.started_at ASC
      `,
    );
    return rows.map((row) => ({ callId: row.call_id, approvalId: row.approval_id }));
  }).pipe(Database.failsAs("BackgroundCallStore.findPendingWithDecidedApproval"));

  const claimForExecution = Effect.fn("BackgroundCallStore.claimForExecution")(function* (claim: {
    readonly id: CallId;
    readonly ownerInstanceId: string;
    readonly leaseExpiresAt: Date;
  }) {
    const rows = yield* decodeCallIds(
      yield* sql`
        UPDATE background_calls
        SET status = 'running', owner_instance_id = ${claim.ownerInstanceId}, lease_expires_at = ${claim.leaseExpiresAt}
        WHERE id = ${claim.id} AND status = 'pending_approval'
        RETURNING id
      `,
    );
    return rows.length > 0;
  }, Database.failsAs("BackgroundCallStore.claimForExecution"));

  const settle = Effect.fn("BackgroundCallStore.settle")(function* (call: SettleCall) {
    const rows = yield* decodeCallIds(
      yield* sql`
        UPDATE background_calls
        SET status = ${call.status}, sealed_result = ${call.sealedResult}, error_message = ${call.errorMessage},
            settled_at = ${call.settledAt}, owner_instance_id = NULL, lease_expires_at = NULL
        WHERE id = ${call.id} AND status IN ('running', 'pending_approval')
        RETURNING id
      `,
    );
    return rows.length > 0;
  }, Database.failsAs("BackgroundCallStore.settle"));

  const expirePending = Effect.fn("BackgroundCallStore.expirePending")(function* (query: {
    readonly now: Date;
    readonly errorMessage: string;
  }) {
    const rows = yield* decodeCallIds(
      yield* sql`
        UPDATE background_calls c
        SET status = 'expired',
            settled_at = coalesce(c.expires_at, ${query.now}),
            error_message = ${query.errorMessage},
            owner_instance_id = NULL,
            lease_expires_at = NULL
        WHERE c.status = 'pending_approval'
          AND ((c.expires_at IS NOT NULL AND c.expires_at <= ${query.now}) OR c.approval_id IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM approvals a WHERE a.id = c.approval_id AND a.status = 'approved'
          )
        RETURNING c.id
      `,
    );
    return rows.map((row) => row.id);
  }, Database.failsAs("BackgroundCallStore.expirePending"));

  const renewLeases = Effect.fn("BackgroundCallStore.renewLeases")(function* (query: {
    readonly ownerInstanceId: string;
    readonly leaseExpiresAt: Date;
  }) {
    yield* sql`
      UPDATE background_calls
      SET lease_expires_at = ${query.leaseExpiresAt}
      WHERE status = 'running' AND owner_instance_id = ${query.ownerInstanceId}
    `;
  }, Database.failsAs("BackgroundCallStore.renewLeases"));

  const failOwnedRunning = Effect.fn("BackgroundCallStore.failOwnedRunning")(function* (query: {
    readonly ownerInstanceId: string;
    readonly settledAt: Date;
    readonly errorMessage: string;
  }) {
    const rows = yield* decodeCallIds(
      yield* sql`
        UPDATE background_calls
        SET status = 'failed',
            error_message = ${query.errorMessage},
            settled_at = ${query.settledAt},
            owner_instance_id = NULL,
            lease_expires_at = NULL
        WHERE status = 'running' AND owner_instance_id = ${query.ownerInstanceId}
        RETURNING id
      `,
    );
    return rows.map((row) => row.id);
  }, Database.failsAs("BackgroundCallStore.failOwnedRunning"));

  const failExpiredLeases = Effect.fn("BackgroundCallStore.failExpiredLeases")(function* (query: {
    readonly now: Date;
    readonly errorMessage: string;
    readonly excludeIds?: ReadonlyArray<CallId> | undefined;
  }) {
    const excludeFilter =
      query.excludeIds === undefined || query.excludeIds.length === 0
        ? sql``
        : sql`AND id NOT IN ${sql.in(query.excludeIds)}`;
    const rows = yield* decodeCallIds(
      yield* sql`
        UPDATE background_calls
        SET status = 'failed',
            error_message = ${query.errorMessage},
            settled_at = ${query.now},
            owner_instance_id = NULL,
            lease_expires_at = NULL
        WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${query.now}
          ${excludeFilter}
        RETURNING id
      `,
    );
    return rows.map((row) => row.id);
  }, Database.failsAs("BackgroundCallStore.failExpiredLeases"));

  const deleteSettledRows = SqlSchema.findAll({
    Request: Schema.Date,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (before) => sql`
      DELETE FROM background_calls
      WHERE settled_at IS NOT NULL AND settled_at < ${before}
      RETURNING id
    `,
  });
  const deleteSettled = Effect.fn("BackgroundCallStore.deleteSettled")(function* (before: Date) {
    return (yield* deleteSettledRows(before)).length;
  }, Database.failsAs("BackgroundCallStore.deleteSettled"));

  const insertWatch = Effect.fn("BackgroundCallStore.insertWatch")(function* (watch: InsertWatch) {
    yield* sql`
      INSERT INTO background_call_watches
        (id, call_id, callback_url, sealed_secret, delivery_status, next_attempt_at, created_at)
      VALUES (${watch.id}, ${watch.callId}, ${watch.callbackUrl}, ${watch.sealedSecret}, 'pending',
              ${watch.nextAttemptAt}, ${watch.createdAt})
    `;
  }, Database.failsAs("BackgroundCallStore.insertWatch"));

  const insertWatchBounded = Effect.fn("BackgroundCallStore.insertWatchBounded")(function* (
    watch: InsertWatch & { readonly maxWatches: number },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`bg_watches:${watch.callId}`}))`;
          const rows = yield* sql`
            INSERT INTO background_call_watches
              (id, call_id, callback_url, sealed_secret, delivery_status, next_attempt_at, created_at)
            SELECT ${watch.id}, ${watch.callId}, ${watch.callbackUrl}, ${watch.sealedSecret}, 'pending',
                   ${watch.nextAttemptAt}, ${watch.createdAt}
            WHERE (SELECT count(*) FROM background_call_watches WHERE call_id = ${watch.callId}) < ${watch.maxWatches}
            RETURNING id
          `;
          return rows.length > 0;
        }),
      )
      .pipe(Database.failsAs("BackgroundCallStore.insertWatchBounded"));
  });

  const countWatchesByCall = Effect.fn("BackgroundCallStore.countWatchesByCall")(function* (callId: CallId) {
    const rows = yield* decodeCount(
      yield* sql`SELECT count(*)::text AS count FROM background_call_watches WHERE call_id = ${callId}`,
    );
    return rows[0]?.count ?? 0;
  }, Database.failsAs("BackgroundCallStore.countWatchesByCall"));

  const listWatchesByCall = Effect.fn("BackgroundCallStore.listWatchesByCall")(function* (callId: CallId) {
    const rows = yield* decodeWatches(yield* sql`${selectWatches} WHERE call_id = ${callId} ORDER BY created_at ASC`);
    return rows.map(toStoredWatch);
  }, Database.failsAs("BackgroundCallStore.listWatchesByCall"));

  const claimDueWatches = Effect.fn("BackgroundCallStore.claimDueWatches")(function* (query: {
    readonly now: Date;
    readonly leaseUntil: Date;
    readonly callId?: CallId | undefined;
    readonly limit: number;
  }) {
    const callFilter = query.callId === undefined ? sql`` : sql`AND w.call_id = ${query.callId}`;
    const rows = yield* decodeWatches(
      yield* sql`
        UPDATE background_call_watches
        SET next_attempt_at = ${query.leaseUntil}
        WHERE id IN (
          SELECT w.id
          FROM background_call_watches w
          JOIN background_calls c ON c.id = w.call_id
          WHERE w.delivery_status = 'pending'
            AND c.status IN ('completed', 'failed', 'denied', 'expired')
            AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= ${query.now})
            ${callFilter}
          ORDER BY w.created_at ASC
          LIMIT ${query.limit}
          FOR UPDATE OF w SKIP LOCKED
        )
        RETURNING id, call_id, callback_url, sealed_secret, delivery_status, attempts, last_status_code, last_error,
                  next_attempt_at, delivered_at, created_at
      `,
    );
    return rows.map(toStoredWatch);
  }, Database.failsAs("BackgroundCallStore.claimDueWatches"));

  const markWatchDelivered = Effect.fn("BackgroundCallStore.markWatchDelivered")(function* (update: {
    readonly id: WatchId;
    readonly statusCode: number;
    readonly deliveredAt: Date;
  }) {
    yield* sql`
      UPDATE background_call_watches
      SET delivery_status = 'delivered',
          attempts = attempts + 1,
          last_status_code = ${update.statusCode},
          last_error = NULL,
          next_attempt_at = NULL,
          delivered_at = ${update.deliveredAt}
      WHERE id = ${update.id}
    `;
  }, Database.failsAs("BackgroundCallStore.markWatchDelivered"));

  const markWatchRetry = Effect.fn("BackgroundCallStore.markWatchRetry")(function* (update: {
    readonly id: WatchId;
    readonly statusCode: number | null;
    readonly error: string;
    readonly nextAttemptAt: Date;
  }) {
    yield* sql`
      UPDATE background_call_watches
      SET attempts = attempts + 1,
          last_status_code = ${update.statusCode},
          last_error = ${update.error},
          next_attempt_at = ${update.nextAttemptAt}
      WHERE id = ${update.id}
    `;
  }, Database.failsAs("BackgroundCallStore.markWatchRetry"));

  const markWatchFailed = Effect.fn("BackgroundCallStore.markWatchFailed")(function* (update: {
    readonly id: WatchId;
    readonly statusCode: number | null;
    readonly error: string;
  }) {
    yield* sql`
      UPDATE background_call_watches
      SET delivery_status = 'failed',
          attempts = attempts + 1,
          last_status_code = ${update.statusCode},
          last_error = ${update.error},
          next_attempt_at = NULL
      WHERE id = ${update.id}
    `;
  }, Database.failsAs("BackgroundCallStore.markWatchFailed"));

  return BackgroundCallStore.of({
    insertRunning,
    insertRunningBounded,
    upsertPendingApproval,
    upsertPendingApprovalBounded,
    transitionRunningToPendingApproval,
    findOwned,
    findManyOwned,
    findById,
    listOwned,
    findPendingByApproval,
    findPendingByContextAndApproval,
    countActiveBySession,
    countActiveByUser,
    findPendingWithDecidedApproval,
    claimForExecution,
    settle,
    expirePending,
    renewLeases,
    failOwnedRunning,
    failExpiredLeases,
    deleteSettled,
    insertWatch,
    insertWatchBounded,
    countWatchesByCall,
    listWatchesByCall,
    claimDueWatches,
    markWatchDelivered,
    markWatchRetry,
    markWatchFailed,
  });
});

export const BackgroundCallStoreLive = Layer.effect(BackgroundCallStore, makeBackgroundCallStore());
