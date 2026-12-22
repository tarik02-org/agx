import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Stream from "effect/Stream";
import * as BlobStore from "./BlobStore.ts";
import * as EventBus from "./EventBus.ts";
import { ApprovalStore } from "./ApprovalStore.ts";
import { ApprovalStoreLive } from "./ApprovalStoreLive.ts";
import { AuditStore } from "./AuditStore.ts";
import { AuditStoreLive } from "./AuditStoreLive.ts";
import type { AuthStore } from "./AuthStore.ts";
import { AuthStoreLive } from "./AuthStoreLive.ts";
import { BackgroundCallStore } from "./BackgroundCallStore.ts";
import { BackgroundCallStoreLive } from "./BackgroundCallStoreLive.ts";
import { ClientStore } from "./ClientStore.ts";
import { ClientStoreLive } from "./ClientStoreLive.ts";
import { deleteClient } from "./ClientsLive.ts";
import { McpContextStore } from "./McpContextStore.ts";
import { McpContextStoreLive } from "./McpContextStoreLive.ts";
import { MemoryStore } from "./memory/MemoryStore.ts";
import { MemoryStoreLive } from "./memory/MemoryStoreLive.ts";
import * as Transactions from "./Transactions.ts";
import { TransactionsLive } from "./TransactionsLive.ts";
import { EventLogStore } from "./EventLogStore.ts";
import { EventLogStoreLive } from "./EventLogStoreLive.ts";
import { ResourceStore } from "./ResourceStore.ts";
import { ResourceStoreLive } from "./ResourceStoreLive.ts";
import { RuleStore } from "./RuleStore.ts";
import { RuleStoreLive } from "./RuleStoreLive.ts";
import { SecretRequestStore } from "./SecretRequestStore.ts";
import { SecretRequestStoreLive } from "./SecretRequestStoreLive.ts";
import { SkillVersionStore } from "./SkillVersionStore.ts";
import { SkillVersionStoreLive } from "./SkillVersionStoreLive.ts";
import { UpstreamOAuthStore } from "./UpstreamOAuthStore.ts";
import { UpstreamOAuthStoreLive } from "./UpstreamOAuthStoreLive.ts";
import * as SkillTree from "./SkillTree.ts";
import {
  Cleanup,
  SweepAborted,
  auditRetention,
  backgroundCallRetention,
  defaults,
  memoryRetention,
} from "./Cleanup.ts";
import type { Options, Report } from "./Cleanup.ts";

const lockKey = "agx-hub:cleanup";

const since = (duration: Duration.Duration) =>
  Effect.map(DateTime.now, (now) => DateTime.toDateUtc(DateTime.subtractDuration(now, duration)));

const isBlobHash = Schema.is(BlobStore.BlobHash);

const formatIssue = SchemaIssue.makeFormatterDefault();

/** Why the sweep did not run, as a round's report says it. */
const sweepAbortedText = (error: SweepAborted): string =>
  error.reason === "Undecodable" && Schema.isSchemaError(error.cause)
    ? formatIssue(error.cause.issue)
    : "the manifest is missing or corrupt";

export const makeCleanup = Effect.fn("makeCleanup")(function* (options: Options) {
  const blobs = yield* BlobStore.BlobStore;
  const transactions = yield* Transactions.Transactions;
  const approvalStore = yield* ApprovalStore;
  const auditStore = yield* AuditStore;
  const backgroundCallStore = yield* BackgroundCallStore;
  const clientStore = yield* ClientStore;
  const contextStore = yield* McpContextStore;
  const eventLogStore = yield* EventLogStore;
  const memoryStore = yield* MemoryStore;
  const resourceStore = yield* ResourceStore;
  const ruleStore = yield* RuleStore;
  const secretRequestStore = yield* SecretRequestStore;
  const versionStore = yield* SkillVersionStore;
  const oauthStore = yield* UpstreamOAuthStore;
  const stores = yield* Effect.context<AuthStore | ClientStore | McpContextStore>();

  /** The blobs a skill version references: its manifest and every file the manifest lists. */
  const marked = Effect.gen(function* () {
    const keep = new Set<string>();
    for (const hash of yield* versionStore.manifestHashes) {
      keep.add(hash);
      const bytes = isBlobHash(hash)
        ? yield* blobs
            .get(hash)
            .pipe(
              Effect.catchTag("BlobIntegrityError", (cause) =>
                Effect.fail(new SweepAborted({ manifestHash: hash, reason: "Corrupt", cause })),
              ),
            )
        : Option.none();
      if (Option.isNone(bytes)) {
        return yield* new SweepAborted({ manifestHash: hash, reason: "Missing" });
      }
      const manifest = yield* SkillTree.decodeManifestJson(new TextDecoder().decode(bytes.value)).pipe(
        Effect.mapError((cause) => new SweepAborted({ manifestHash: hash, reason: "Undecodable", cause })),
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
    if (!(yield* transactions.tryLock(lockKey))) {
      return null;
    }
    const now = DateTime.toDateUtc(yield* DateTime.now);
    const oauthFlows = yield* oauthStore.deleteExpiredFlows(now);
    const secretRequests = yield* secretRequestStore.deleteSpent(now);
    const dayAgo = yield* since(Duration.days(1));
    const approvals = yield* approvalStore.deleteSettled(dayAgo);
    const backgroundCalls = yield* backgroundCallStore.deleteSettled(yield* since(options.backgroundCallRetention));
    const expiredRules = yield* ruleStore.deleteExpired(now);
    const departedRules = yield* ruleStore.deleteDeparted;
    const departedResources = yield* resourceStore.deleteDeparted;
    const departedMemories = yield* memoryStore.deleteDeparted;
    const departedClients = yield* clientStore.departed;
    for (const client of departedClients) {
      yield* deleteClient(client.userId, client.id).pipe(Effect.provideContext(stores));
    }
    const emptyRules = yield* ruleStore.deleteEmpty;
    const contexts = yield* contextStore.deleteUnauthenticated;
    const busEvents = yield* eventLogStore.deleteBefore(yield* since(EventBus.logRetention));
    const auditEntries = yield* auditStore.deleteBefore(yield* since(options.auditRetention));
    const memories = yield* memoryStore.deleteBefore(yield* since(options.memoryRetention));
    // A sweep that cannot run removes no blob; it must not roll back what the other steps removed.
    const swept = yield* sweepBlobs.pipe(
      Effect.map((blobs) => ({ blobs, sweepFailure: null })),
      Effect.catchTags({
        SweepAborted: (error) =>
          Effect.succeed({ blobs: 0, sweepFailure: `manifest ${error.manifestHash}: ${sweepAbortedText(error)}` }),
        DatabaseError: (error) => Effect.succeed({ blobs: 0, sweepFailure: error.message }),
      }),
    );
    const report: Report = {
      oauthFlows,
      secretRequests,
      approvals,
      backgroundCalls,
      expiredRules,
      departed: departedRules + departedResources + departedMemories + departedClients.length + emptyRules,
      contexts,
      busEvents,
      auditEntries,
      memories,
      ...swept,
    };
    return report;
  });

  // A database failure is a broken deployment for this round; the worker logs it and tries again next time (`run`).
  const runOnce = transactions.run(round).pipe(Effect.withSpan("Cleanup.runOnce"));

  return Cleanup.of({ runOnce });
});

/**
 * Runs a round every `interval`, the first right at start; a failed round is logged and the next runs on schedule.
 */
export const run = Effect.fn("Cleanup.run")(function* (
  interval: Duration.Input,
): Effect.fn.Return<never, never, Cleanup> {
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
  backgroundCallRetention,
  memoryRetention,
  blobGrace: Config.Duration("AGX_HUB_BLOB_GRACE").pipe(Config.withDefault(defaults.blobGrace)),
});

/**
 * The worker for the lifetime of the layer, configured by `AGX_HUB_CLEANUP_INTERVAL` (default 1 hour; `0 seconds`
 * turns it off), `AGX_HUB_AUDIT_RETENTION` (default 90 days), `AGX_HUB_BACKGROUND_CALL_RETENTION` (default 7 days),
 * `AGX_HUB_MEMORY_RETENTION` (default 90 days) and `AGX_HUB_BLOB_GRACE` (default 1 day, at least twice `BlobStore.touchAfter`).
 */
export const CleanupLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { interval, auditRetention, backgroundCallRetention, memoryRetention, blobGrace } = yield* config;
    if (Duration.isLessThan(blobGrace, Duration.times(BlobStore.touchAfter, 2))) {
      return yield* Effect.die(
        `AGX_HUB_BLOB_GRACE must be at least ${Duration.format(Duration.times(BlobStore.touchAfter, 2))}`,
      );
    }
    if (Duration.isZero(interval)) {
      return yield* Effect.logInfo("The cleanup worker is off (AGX_HUB_CLEANUP_INTERVAL is zero)");
    }
    const cleanup = yield* makeCleanup({ auditRetention, backgroundCallRetention, memoryRetention, blobGrace });
    yield* Effect.forkScoped(run(interval).pipe(Effect.provideService(Cleanup, cleanup)));
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      TransactionsLive,
      ApprovalStoreLive,
      AuditStoreLive,
      AuthStoreLive,
      BackgroundCallStoreLive,
      ClientStoreLive,
      McpContextStoreLive,
      MemoryStoreLive,
      EventLogStoreLive,
      ResourceStoreLive,
      RuleStoreLive,
      SecretRequestStoreLive,
      SkillVersionStoreLive,
      UpstreamOAuthStoreLive,
    ),
  ),
);
