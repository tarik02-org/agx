/**
 * The cleanup worker: removes what nothing needs any more, once per interval.
 *
 * - upstream OAuth sign-ins that expired unfinished (`upstream_oauth_flows`), and links to paste a connection's secret
 *   (`secret_requests`) that expired or were used;
 * - approvals that can no longer let a call through (used, denied or expired) a day after that;
 * - rules past their `expiresAt` (time-limited grants), which no selection or listing counts any more, are deleted;
 * - the rules, personal resources and machines (with the credentials bound to them) of people no longer in the
 *   organization are deleted: removing a member goes through Better Auth, on a connection of its own, before
 *   `Configuration.forgetMember`, so a failure between the two leaves them; so are rules left without a target;
 * - deleted credentials lose their secret (`sealed`, `oauth_state`) once deleted longer than the secret retention;
 * - deleted rows (`Live`) go for good once deleted longer than the deleted retention, each after what references it:
 *   a rule's targets, a bundle's items, a machine's API tokens, grant settings and approvals, a resource's credentials,
 *   secrets, registrations, secret requests and approvals, a skill source's imports and versions, a team's
 *   memberships, rules and credentials, and a credential's OAuth sign-ins (a skill source using it keeps no credential).
 *   This is the only place rows of those tables are removed;
 * - contexts of harness credentials that no longer authenticate (`ContextKeys.forgetOrphans`; revoking a token or
 *   deleting a machine forgets them at once, this catches grants that expired or were revoked by Better Auth);
 * - the event bus's log past `EventBus.logRetention`;
 * - audit log entries (`tool_calls`) older than the audit retention;
 * - blobs no skill version references, by mark and sweep: every manifest a `skill_versions` row names, and every
 *   file that manifest lists, is marked; an unmarked blob stored longer ago than the grace period is removed. A put of
 *   bytes the store has already renews their stored time (`BlobStore.touchAfter`), so a writer between its put and
 *   its reference never loses the blob, as long as the grace period is far longer than an import takes. A manifest
 *   that cannot be read stops the sweep (reported in the round's `sweepFailure`): its files are unknown, so no blob
 *   is removed, while the other steps still commit. Leftovers of interrupted
 *   streamed puts older than the grace period go too.
 *
 * Every replica runs the worker; a round runs in one transaction holding a PostgreSQL advisory lock, taken without
 * waiting, so at most one replica cleans at a time and the others skip that round.
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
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
import * as ContextKeys from "./ContextKeys.ts";
import * as EventBus from "./EventBus.ts";
import * as Live from "./Live.ts";
import * as Machines from "./Machines.ts";
import * as ResourceStore from "./ResourceStore.ts";
import * as SkillTree from "./SkillTree.ts";

export interface Options {
  /** How long the audit log keeps a call. */
  readonly auditRetention: Duration.Duration;
  /** How long an unreferenced blob is kept after it was stored (or last put again). */
  readonly blobGrace: Duration.Duration;
  /** How long a deleted row is kept, which restoring it needs, before it goes for good. */
  readonly deletedRetention: Duration.Duration;
  /** How long a deleted credential keeps its secret; at most `deletedRetention`. */
  readonly deletedSecretRetention: Duration.Duration;
}

export const defaults: Options = {
  auditRetention: Duration.days(90),
  blobGrace: Duration.days(1),
  deletedRetention: Duration.days(30),
  deletedSecretRetention: Duration.days(7),
};

/** What one round removed; `null` when another replica held the lock and this one skipped the round. */
export interface Report {
  readonly oauthFlows: number;
  readonly secretRequests: number;
  readonly approvals: number;
  readonly expiredRules: number;
  /** Rules, personal resources and machines of people who left the organization, and rules left without a target. */
  readonly departed: number;
  /** Deleted credentials whose secret was wiped. */
  readonly wipedSecrets: number;
  /** Deleted rows removed for good, not counting what referenced them. */
  readonly purged: number;
  readonly contexts: number;
  readonly busEvents: number;
  readonly auditEntries: number;
  readonly blobs: number;
  /** Why the blob sweep removed nothing this round, when it could not run; the rest of the round still commits. */
  readonly sweepFailure: string | null;
}

/** A manifest could not be read, so the sweep cannot know which blobs it keeps alive. */
export class SweepAborted extends Schema.TaggedError<SweepAborted>()("SweepAborted", {
  manifestHash: Schema.String,
  description: Schema.String,
}) {}

export class Cleanup extends Context.Service<
  Cleanup,
  {
    /** One round; `null` when another replica is cleaning. */
    readonly runOnce: Effect.Effect<Report | null>;
  }
>()("@agx-hub/server/Cleanup") {}

const lockKey = "agx-hub:cleanup";

const since = (duration: Duration.Duration) =>
  Effect.map(DateTime.now, (now) => DateTime.toDateUtc(DateTime.subtractDuration(now, duration)));

const count = (rows: ReadonlyArray<unknown>) => rows.length;

const decodeManifest = Schema.decodeUnknownEffect(SkillTree.ManifestJson);
const isBlobHash = Schema.is(BlobStore.BlobHash);

export const make = Effect.fn("Cleanup.make")(function* (options: Options) {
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

  /** Removes for good the rows deleted before `cutoff`, and what references them first. */
  const purge = Effect.fn("Cleanup.purge")(function* (cutoff: Date) {
    const resources = sql`(SELECT key FROM resources WHERE deleted_at < ${cutoff})`;
    const bundles = sql`(SELECT key FROM bundles WHERE deleted_at < ${cutoff})`;
    const teams = sql`(SELECT id FROM teams WHERE deleted_at < ${cutoff})`;
    const machines = sql`(SELECT id FROM machines WHERE deleted_at < ${cutoff})`;
    const sources = sql`(SELECT key FROM skill_sources WHERE deleted_at < ${cutoff})`;
    const rules = sql`(SELECT id FROM rules WHERE deleted_at < ${cutoff} OR team_id IN ${teams})`;

    yield* sql`
      DELETE FROM rule_targets
      WHERE rule_id IN ${rules} OR resource_key IN ${resources} OR bundle_key IN ${bundles}
    `;
    const purgedRules = count(yield* sql`DELETE FROM rules WHERE id IN ${rules} RETURNING id`);
    yield* sql`
      DELETE FROM bundle_items
      WHERE bundle_key IN ${bundles} OR resource_key IN ${resources} OR child_bundle_key IN ${bundles}
    `;
    const purgedBundles = count(yield* sql`DELETE FROM bundles WHERE key IN ${bundles} RETURNING key`);

    yield* sql`DELETE FROM tool_approvals WHERE machine_id IN ${machines} OR resource_key IN ${resources}`;
    yield* sql`DELETE FROM api_tokens WHERE machine_id IN ${machines}`;
    yield* sql`DELETE FROM oauth_grant_settings WHERE machine_id IN ${machines}`;
    const purgedMachines = count(yield* sql`DELETE FROM machines WHERE id IN ${machines} RETURNING id`);

    const credentials = yield* sql<{ id: string }>`
      SELECT id FROM upstream_credentials
      WHERE deleted_at < ${cutoff} OR resource_key IN ${resources} OR team_id IN ${teams}
    `;
    const credentialIds = credentials.map((row) => row.id);
    if (credentialIds.length > 0) {
      yield* sql`DELETE FROM upstream_oauth_flows WHERE credential_id IN ${sql.in(credentialIds)}`;
      yield* sql`UPDATE skill_sources SET credential_id = NULL WHERE credential_id IN ${sql.in(credentialIds)}`;
      yield* sql`DELETE FROM upstream_credentials WHERE id IN ${sql.in(credentialIds)}`;
    }

    yield* sql`DELETE FROM upstream_server_secrets WHERE resource_key IN ${resources}`;
    yield* sql`DELETE FROM upstream_oauth_clients WHERE resource_key IN ${resources}`;
    yield* sql`DELETE FROM secret_requests WHERE resource_key IN ${resources}`;
    const purgedResources = count(yield* sql`DELETE FROM resources WHERE key IN ${resources} RETURNING key`);

    yield* sql`DELETE FROM skill_versions WHERE source_key IN ${sources}`;
    yield* sql`DELETE FROM skill_imports WHERE source_key IN ${sources}`;
    const purgedSources = count(yield* sql`DELETE FROM skill_sources WHERE key IN ${sources} RETURNING key`);

    yield* sql`DELETE FROM team_members WHERE team_id IN ${teams}`;
    const purgedTeams = count(yield* sql`DELETE FROM teams WHERE id IN ${teams} RETURNING id`);

    return (
      purgedRules +
      purgedBundles +
      purgedMachines +
      credentialIds.length +
      purgedResources +
      purgedSources +
      purgedTeams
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
        DELETE FROM tool_approvals
        WHERE (status IN ('used', 'denied') AND coalesce(decided_at, created_at) < ${dayAgo}) OR expires_at < ${dayAgo}
        RETURNING id
      `,
    );
    const expiredRules = count(
      yield* sql`
        UPDATE rules SET deleted_at = now() WHERE deleted_at IS NULL AND expires_at <= ${now} RETURNING id
      `,
    );
    const departedRules = count(
      yield* sql`
        UPDATE rules r SET deleted_at = now()
        WHERE r.deleted_at IS NULL AND r.user_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM members m WHERE m.organization_id = r.organization_id AND m.user_id = r.user_id)
        RETURNING id
      `,
    );
    const departedResources = yield* ResourceStore.softDelete(
      sql,
      sql`owner_user_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM members m
        WHERE m.organization_id = resources.organization_id AND m.user_id = resources.owner_user_id
      )`,
    );
    const departedMachines = yield* sql<{ id: string; user_id: string }>`
      SELECT id, user_id FROM ${sql.literal(Live.machines)} d
      WHERE NOT EXISTS (SELECT 1 FROM members m WHERE m.organization_id = d.organization_id AND m.user_id = d.user_id)
    `;
    for (const machine of departedMachines) {
      yield* Machines.softDelete(sql, machine.user_id, machine.id);
    }
    const emptyRules = count(
      yield* sql`
        UPDATE rules r SET deleted_at = now()
        WHERE r.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM ${sql.literal(Live.ruleTargets)} t WHERE t.rule_id = r.id)
        RETURNING id
      `,
    );
    const wipedSecrets = count(
      yield* sql`
        UPDATE upstream_credentials SET sealed = NULL, oauth_state = NULL
        WHERE deleted_at < ${yield* since(options.deletedSecretRetention)} AND sealed IS NOT NULL
        RETURNING id
      `,
    );
    const purged = yield* purge(yield* since(options.deletedRetention));
    const contexts = count(yield* ContextKeys.forgetOrphans(sql));
    const busEvents = count(
      yield* sql`DELETE FROM bus_events WHERE created_at < ${yield* since(EventBus.logRetention)} RETURNING id`,
    );
    const auditEntries = count(
      yield* sql`DELETE FROM tool_calls WHERE created_at < ${yield* since(options.auditRetention)} RETURNING id`,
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
      departed: departedRules + departedResources + departedMachines.length + emptyRules,
      wipedSecrets,
      purged,
      contexts,
      busEvents,
      auditEntries,
      ...swept,
    };
    return report;
  });

  const runOnce = sql.withTransaction(round).pipe(
    // A database failure is a broken deployment for this round; the worker logs it and tries again next time.
    Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die }),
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

/** How long the audit log keeps a call: `AGX_HUB_AUDIT_RETENTION`, by default 90 days. */
export const auditRetention = Config.Duration("AGX_HUB_AUDIT_RETENTION").pipe(
  Config.withDefault(defaults.auditRetention),
);

const config = Config.all({
  interval: Config.Duration("AGX_HUB_CLEANUP_INTERVAL").pipe(Config.withDefault(Duration.hours(1))),
  auditRetention,
  blobGrace: Config.Duration("AGX_HUB_BLOB_GRACE").pipe(Config.withDefault(defaults.blobGrace)),
  deletedRetention: Config.Duration("AGX_HUB_DELETED_RETENTION").pipe(Config.withDefault(defaults.deletedRetention)),
  deletedSecretRetention: Config.Duration("AGX_HUB_DELETED_SECRET_RETENTION").pipe(
    Config.withDefault(defaults.deletedSecretRetention),
  ),
});

/**
 * The worker for the lifetime of the layer, configured by `AGX_HUB_CLEANUP_INTERVAL` (default 1 hour; `0 seconds`
 * turns it off), `AGX_HUB_AUDIT_RETENTION` (default 90 days), `AGX_HUB_BLOB_GRACE` (default 1 day, at least twice
 * `BlobStore.touchAfter`), `AGX_HUB_DELETED_RETENTION` (default 30 days) and `AGX_HUB_DELETED_SECRET_RETENTION`
 * (default 7 days, at most the former).
 */
export const layer: Layer.Layer<never, Config.ConfigError, SqlClient.SqlClient | BlobStore.BlobStore> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { interval, auditRetention, blobGrace, deletedRetention, deletedSecretRetention } = yield* config;
      if (Duration.isLessThan(blobGrace, Duration.times(BlobStore.touchAfter, 2))) {
        return yield* Effect.die(
          `AGX_HUB_BLOB_GRACE must be at least ${Duration.format(Duration.times(BlobStore.touchAfter, 2))}`,
        );
      }
      if (Duration.isGreaterThan(deletedSecretRetention, deletedRetention)) {
        return yield* Effect.die("AGX_HUB_DELETED_SECRET_RETENTION must not be longer than AGX_HUB_DELETED_RETENTION");
      }
      if (Duration.isZero(interval)) {
        return yield* Effect.logInfo("The cleanup worker is off (AGX_HUB_CLEANUP_INTERVAL is zero)");
      }
      const cleanup = yield* make({ auditRetention, blobGrace, deletedRetention, deletedSecretRetention });
      yield* Effect.forkScoped(run(interval).pipe(Effect.provideService(Cleanup, cleanup)));
    }),
  );
