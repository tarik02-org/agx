/**
 * The cleanup worker: removes what nothing needs any more, once per interval.
 *
 * - upstream OAuth sign-ins that expired unfinished (`upstream_oauth_flows`), and links to paste a connection's secret
 *   (`secret_requests`) that expired or were used;
 * - approvals that can no longer let a call through (used, denied or expired) a day after that;
 * - rules past their `expiresAt` (time-limited grants), which no selection or listing counts any more, are deleted;
 * - the rules, personal resources, memories and clients (with the credentials bound to them) of people no longer in the
 *   organization are deleted: removing a member goes through Better Auth, on a connection of its own, before
 *   `Configuration.forgetMember`, so a failure between the two leaves them; so are rules left without a target;
 * - contexts of OAuth grants that no longer authenticate, without an unrevoked, unexpired access or refresh token
 *   (revoking a token or deleting a client deletes its contexts by cascade; this catches grants that expired or were
 *   revoked by Better Auth);
 * - the event bus's log past `EventBus.logRetention`;
 * - audit log entries (`audit_events`) older than the audit retention;
 * - memories deleted, and versions of memories replaced, longer ago than the memory retention;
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
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as BlobStore from "./BlobStore.ts";
import type * as Database from "./Database.ts";

export interface Options {
  /** How long the audit log keeps a call. */
  readonly auditRetention: Duration.Duration;
  /** How long settled background call outcomes (and their watches) are kept. */
  readonly backgroundCallRetention: Duration.Duration;
  /** How long deleted memories and replaced versions of memories are kept, and may be restored. */
  readonly memoryRetention: Duration.Duration;
  /** How long an unreferenced blob is kept after it was stored (or last put again). */
  readonly blobGrace: Duration.Duration;
}

export const defaults: Options = {
  auditRetention: Duration.days(90),
  backgroundCallRetention: Duration.days(7),
  memoryRetention: Duration.days(90),
  blobGrace: Duration.days(1),
};

/** What one round removed; `null` when another replica held the lock and this one skipped the round. */
export interface Report {
  readonly oauthFlows: number;
  readonly secretRequests: number;
  readonly approvals: number;
  readonly backgroundCalls: number;
  readonly expiredRules: number;
  /** Rules, personal resources, memories and clients of people who left the organization, and rules left without a target. */
  readonly departed: number;
  readonly contexts: number;
  readonly busEvents: number;
  readonly auditEntries: number;
  /** Deleted memories, and replaced versions of memories. */
  readonly memories: number;
  readonly blobs: number;
  /** Why the blob sweep removed nothing this round, when it could not run; the rest of the round still commits. */
  readonly sweepFailure: string | null;
}

/**
 * A manifest could not be read, so the sweep cannot know which blobs it keeps alive: it is missing, its bytes do not
 * match its hash (`cause` the `BlobIntegrityError`), or they do not decode (`cause` the `SchemaError`).
 */
export class SweepAborted extends Schema.TaggedError<SweepAborted>()("SweepAborted", {
  manifestHash: Schema.String,
  reason: Schema.Literals(["Missing", "Corrupt", "Undecodable"]),
  cause: Schema.optional(Schema.Union([BlobStore.BlobIntegrityError, Schema.instanceOf(Schema.SchemaError)])),
}) {
  override get message(): string {
    return `The sweep cannot read manifest ${this.manifestHash} (${this.reason})`;
  }
}

export class Cleanup extends Context.Service<
  Cleanup,
  {
    /** One round; `null` when another replica is cleaning. */
    readonly runOnce: Effect.Effect<Report | null, Database.DatabaseError>;
  }
>()("@agx-hub/server/Cleanup") {}

/** How long the audit log keeps a call: `AGX_HUB_AUDIT_RETENTION`, by default 90 days. */
export const auditRetention = Config.Duration("AGX_HUB_AUDIT_RETENTION").pipe(
  Config.withDefault(defaults.auditRetention),
);

/** How long settled background call outcomes are kept: `AGX_HUB_BACKGROUND_CALL_RETENTION`, by default 7 days. */
export const backgroundCallRetention = Config.Duration("AGX_HUB_BACKGROUND_CALL_RETENTION").pipe(
  Config.withDefault(defaults.backgroundCallRetention),
);

/** How long deleted memories and replaced versions are kept: `AGX_HUB_MEMORY_RETENTION`, by default 90 days. */
export const memoryRetention = Config.Duration("AGX_HUB_MEMORY_RETENTION").pipe(
  Config.withDefault(defaults.memoryRetention),
);
