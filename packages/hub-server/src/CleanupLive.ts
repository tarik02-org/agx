import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as BlobStore from "./BlobStore.ts";
import * as EventBus from "./EventBus.ts";
import { deleteClient } from "./ClientsLive.ts";
import * as ResourceStore from "./ResourceStore.ts";
import * as SkillTree from "./SkillTree.ts";
import { Cleanup, SweepAborted, auditRetention, defaults } from "./Cleanup.ts";
import type { Options, Report } from "./Cleanup.ts";

const lockKey = "agx-hub:cleanup";

const since = (duration: Duration.Duration) =>
  Effect.map(DateTime.now, (now) => DateTime.toDateUtc(DateTime.subtractDuration(now, duration)));

const count = (rows: ReadonlyArray<unknown>) => rows.length;

const decodeManifest = Schema.decodeUnknownEffect(SkillTree.ManifestJson);
const isBlobHash = Schema.is(BlobStore.BlobHash);

export const makeCleanup = Effect.fn("makeCleanup")(function* (options: Options) {
  const sql = yield* SqlClient.SqlClient;
  const blobs = yield* BlobStore.BlobStore;

  /** The blobs a skill version references: its manifest and every file the manifest lists. */
  const marked = Effect.gen(function* () {
    const rows = yield* sql<{ manifest_hash: string }>`SELECT DISTINCT manifest_hash FROM skill_versions`;
    const keep = new Set<string>();
    for (const { manifest_hash: hash } of rows) {
      keep.add(hash);
      const bytes = isBlobHash(hash)
        ? yield* blobs.get(hash).pipe(Effect.catchTag("BlobIntegrityError", () => Effect.succeedNone))
        : Option.none();
      if (Option.isNone(bytes)) {
        return yield* new SweepAborted({ manifestHash: hash, description: "the manifest is missing or corrupt" });
      }
      const manifest = yield* decodeManifest(new TextDecoder().decode(bytes.value)).pipe(
        Effect.mapError((error) => new SweepAborted({ manifestHash: hash, description: error.message })),
      );
      for (const file of manifest.files) {
        keep.add(file.hash);
      }
    }
    return keep;
  });

  const sweepBlobs = Effect.gen(function* () {
    const before = DateTime.subtractDuration(yield* DateTime.now, options.blobGrace);
    yield* blobs.removeAbandoned(before);
    const keep = yield* marked;
    return yield* blobs.list.pipe(
      Stream.filter((listed) => !keep.has(listed.hash) && DateTime.isLessThan(listed.storedAt, before)),
      Stream.mapEffect((listed) => Effect.as(blobs.remove(listed.hash), 1)),
      Stream.runFold(
        () => 0,
        (total, removed) => total + removed,
      ),
    );
  });

  const round = Effect.gen(function* () {
    const [lock] = yield* sql<{ locked: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS locked`;
    if (lock?.locked !== true) {
      return null;
    }
    const now = DateTime.toDateUtc(yield* DateTime.now);
    const oauthFlows = count(yield* sql`DELETE FROM upstream_oauth_flows WHERE expires_at < ${now} RETURNING state`);
    const secretRequests = count(
      yield* sql`DELETE FROM secret_requests WHERE expires_at < ${now} OR used_at IS NOT NULL RETURNING id`,
    );
    const dayAgo = yield* since(Duration.days(1));
    const approvals = count(
      yield* sql`
        DELETE FROM approvals
        WHERE (status IN ('used', 'denied') AND coalesce(decided_at, created_at) < ${dayAgo}) OR expires_at < ${dayAgo}
        RETURNING id
      `,
    );
    const expiredRules = count(
      yield* sql`
        DELETE FROM rules WHERE expires_at <= ${now} RETURNING id
      `,
    );
    const departedRules = count(
      yield* sql`
        DELETE FROM rules r
        WHERE r.user_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM members m WHERE m.organization_id = r.organization_id AND m.user_id = r.user_id)
        RETURNING id
      `,
    );
    const departedResources = yield* ResourceStore.deleteWhere(
      sql,
      sql`owner_user_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM members m
        WHERE m.organization_id = resources.organization_id AND m.user_id = resources.owner_user_id
      )`,
    );
    const departedClients = yield* sql<{ id: string; user_id: string }>`
      SELECT id, user_id FROM clients d
      WHERE NOT EXISTS (SELECT 1 FROM members m WHERE m.organization_id = d.organization_id AND m.user_id = d.user_id)
    `;
    for (const client of departedClients) {
      yield* deleteClient(sql, client.user_id, client.id);
    }
    const emptyRules = count(
      yield* sql`
        DELETE FROM rules r
        WHERE NOT EXISTS (SELECT 1 FROM rule_targets t WHERE t.rule_id = r.id)
        RETURNING id
      `,
    );
    // An OAuth grant's contexts go once nothing of it authenticates any more; an API token's go with it.
    const contexts = count(
      yield* sql`
        DELETE FROM mcp_contexts c
        WHERE c.credential = 'oauth' AND NOT EXISTS (
          SELECT 1 FROM oauth_access_tokens t
          WHERE t.user_id = c.user_id AND t.client_id = c.oauth_client_id AND t.reference_id = c.client_id
            AND t.revoked IS NULL AND t.expires_at > now()
        ) AND NOT EXISTS (
          SELECT 1 FROM oauth_refresh_tokens r
          WHERE r.user_id = c.user_id AND r.client_id = c.oauth_client_id AND r.reference_id = c.client_id
            AND r.revoked IS NULL AND (r.expires_at IS NULL OR r.expires_at > now())
        )
        RETURNING c.id
      `,
    );
    const busEvents = count(
      yield* sql`DELETE FROM bus_events WHERE created_at < ${yield* since(EventBus.logRetention)} RETURNING id`,
    );
    const auditEntries = count(
      yield* sql`DELETE FROM audit_events WHERE created_at < ${yield* since(options.auditRetention)} RETURNING id`,
    );
    // A sweep that cannot run removes no blob; it must not roll back what the other steps removed.
    const swept = yield* sweepBlobs.pipe(
      Effect.map((blobs) => ({ blobs, sweepFailure: null })),
      Effect.catchTags({
        SweepAborted: (error) =>
          Effect.succeed({ blobs: 0, sweepFailure: `manifest ${error.manifestHash}: ${error.description}` }),
        BlobStoreError: (error) => Effect.succeed({ blobs: 0, sweepFailure: error.message }),
      }),
    );
    const report: Report = {
      oauthFlows,
      secretRequests,
      approvals,
      expiredRules,
      departed: departedRules + departedResources + departedClients.length + emptyRules,
      contexts,
      busEvents,
      auditEntries,
      ...swept,
    };
    return report;
  });

  const runOnce = sql.withTransaction(round).pipe(
    // A database failure is a broken deployment for this round; the worker logs it and tries again next time.
    Effect.catchTag("SqlError", Effect.die),
    Effect.withSpan("Cleanup.runOnce"),
  );

  return Cleanup.of({ runOnce });
});

/**
 * Runs a round every `interval`, the first right at start; a failed round is logged and the next runs on schedule.
 */
export const run = (interval: Duration.Input): Effect.Effect<never, never, Cleanup> =>
  Effect.gen(function* () {
    const cleanup = yield* Cleanup;
    return yield* cleanup.runOnce.pipe(
      Effect.tap((report) =>
        report === null
          ? Effect.logDebug("Another replica is cleaning up; skipped this round")
          : (report.sweepFailure === null
              ? Effect.logInfo("Cleaned up")
              : Effect.logWarning("Cleaned up, but could not sweep blobs")
            ).pipe(Effect.annotateLogs({ ...report })),
      ),
      Effect.catchCause((cause) => Effect.logError("Cleanup round failed", cause)),
      Effect.repeat(Schedule.spaced(interval)),
      Effect.andThen(Effect.never),
    );
  });

const config = Config.all({
  interval: Config.Duration("AGX_HUB_CLEANUP_INTERVAL").pipe(Config.withDefault(Duration.hours(1))),
  auditRetention,
  blobGrace: Config.Duration("AGX_HUB_BLOB_GRACE").pipe(Config.withDefault(defaults.blobGrace)),
});

/**
 * The worker for the lifetime of the layer, configured by `AGX_HUB_CLEANUP_INTERVAL` (default 1 hour; `0 seconds`
 * turns it off), `AGX_HUB_AUDIT_RETENTION` (default 90 days) and `AGX_HUB_BLOB_GRACE` (default 1 day, at least twice
 * `BlobStore.touchAfter`).
 */
export const CleanupLive: Layer.Layer<never, Config.ConfigError, SqlClient.SqlClient | BlobStore.BlobStore> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { interval, auditRetention, blobGrace } = yield* config;
      if (Duration.isLessThan(blobGrace, Duration.times(BlobStore.touchAfter, 2))) {
        return yield* Effect.die(
          `AGX_HUB_BLOB_GRACE must be at least ${Duration.format(Duration.times(BlobStore.touchAfter, 2))}`,
        );
      }
      if (Duration.isZero(interval)) {
        return yield* Effect.logInfo("The cleanup worker is off (AGX_HUB_CLEANUP_INTERVAL is zero)");
      }
      const cleanup = yield* makeCleanup({ auditRetention, blobGrace });
      yield* Effect.forkScoped(run(interval).pipe(Effect.provideService(Cleanup, cleanup)));
    }),
  );
