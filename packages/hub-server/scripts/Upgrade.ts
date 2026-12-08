/**
 * Moves a database of agx hub before 0.3 (migrations 1 to 9, two secrets) to 0.3 (migration 1, one `AGX_HUB_SECRET`),
 * keeping what is still in use. `upgrade-0.3.ts` runs it; docs/hub/upgrading-0.3.md says what it keeps and drops.
 *
 * In one transaction:
 *
 * 1. agx hub's tables move aside into the schema `agx_hub_0_2`, with their migrations ledger; the functions and
 *    triggers of the old schema go, and so do the columns agx hub had added to Better Auth's tables
 *    (`updated_at`, `teams.deleted_at`, after deleting the teams it marked deleted).
 * 2. The migrations create the new schema, as on an empty database, and record migration 1.
 * 3. What is not deleted is copied into it: machines become clients (with the settings of their tokens and grants),
 *    their OAuth grants follow them, rules name `client:<slug>` and `harness-def:` where they named `machine:` and
 *    `harness-name:`, contexts are keyed by columns, the audit log keeps the client's name. API tokens are not copied:
 *    their secrets start `bk_`, which no longer authenticates. Transient rows (sign-ins, secret links, approvals, the
 *    event log, sessions and verifications) are not copied either.
 * 4. Every value sealed with the old master key is sealed again with the key derived from the new secret, and every
 *    value Better Auth encrypted with the old auth secret (second factors, confidential OAuth clients\' secrets) with
 *    the new Better Auth secret.
 * 5. The old schema is dropped.
 */
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import * as Aead from "effect/crypto/Aead";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Database from "../src/Database.ts";
import * as Encryption from "../src/Encryption.ts";
import * as MasterKey from "../src/MasterKey.ts";
import * as RootSecret from "../src/RootSecret.ts";

/** A step of the upgrade failed; `step` says which. Nothing of it is kept: the transaction rolls back. */
export class UpgradeFailed extends Schema.TaggedError<UpgradeFailed>()("UpgradeFailed", {
  step: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The upgrade failed at: ${this.step}`;
  }
}

/** The secrets of before, and the one of now. */
export interface Secrets {
  /** `AGX_HUB_MASTER_KEY`: 32 bytes. */
  readonly masterKey: Uint8Array;
  /** `AGX_HUB_AUTH_SECRET`. */
  readonly authSecret: Redacted.Redacted<string>;
  /** `AGX_HUB_SECRET`. */
  readonly secret: Redacted.Redacted<string>;
}

/** The schema the old tables move into while their rows are copied. */
export const oldSchema = "agx_hub_0_2";

/** agx hub's own tables before 0.3, which move aside. */
const oldTables = [
  "blobs",
  "blob_chunks",
  "machines",
  "api_tokens",
  "oauth_grant_settings",
  "used_totp_codes",
  "resources",
  "instruction_versions",
  "bundles",
  "bundle_items",
  "rules",
  "rule_targets",
  "config_revisions",
  "mcp_contexts",
  "upstream_credentials",
  "upstream_oauth_flows",
  "upstream_server_secrets",
  "upstream_oauth_clients",
  "secret_requests",
  "tool_approvals",
  "tool_calls",
  "skill_sources",
  "skill_imports",
  "skill_versions",
  "bus_events",
  "effect_sql_migrations",
] as const;

/** Better Auth's tables agx hub had given an `updated_at`; the migration gives it to them again. */
const authTablesWithUpdatedAt = [
  "organizations",
  "members",
  "invitations",
  "passkeys",
  "two_factors",
  "oauth_access_tokens",
  "oauth_refresh_tokens",
] as const;

const old = (table: string) => `${oldSchema}.${table}`;

/**
 * The statements that move the old tables aside and make room for the migration (step 1). Each one is a statement of
 * its own: the driver runs one at a time.
 */
const moveAside = [
  `CREATE SCHEMA ${oldSchema}`,
  ...oldTables.map((table) => `ALTER TABLE public.${table} SET SCHEMA ${oldSchema}`),
  // Their foreign keys would hold Better Auth's rows (a deleted team, say) in place; nothing writes them any more.
  `DO $$
   DECLARE constraint_row record;
   BEGIN
     FOR constraint_row IN
       SELECT c.conname, t.relname FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = '${oldSchema}' AND c.contype = 'f'
     LOOP
       EXECUTE format('ALTER TABLE ${oldSchema}.%I DROP CONSTRAINT %I', constraint_row.relname, constraint_row.conname);
     END LOOP;
   END $$`,
  "DROP FUNCTION public.set_updated_at() CASCADE",
  "DROP FUNCTION public.bump_config_revision() CASCADE",
  "DROP FUNCTION public.fill_parent_key() CASCADE",
  "DELETE FROM teams WHERE deleted_at IS NOT NULL",
  "ALTER TABLE teams DROP COLUMN deleted_at",
  ...authTablesWithUpdatedAt.map((table) => `ALTER TABLE ${table} DROP COLUMN updated_at`),
];

/** A new ID of the 0.3 scheme (`RandomId`), made in SQL: the prefix and 16 random bytes in unpadded base64url. */
const newId = (prefix: string) =>
  `'${prefix}' || rtrim(translate(encode(uuid_send(gen_random_uuid()), 'base64'), '+/', '-_'), '=')`;

/** A machine's client ID: the same random part under the client prefix. */
const clientIdOf = (machineId: string) => `'cli_' || substr(${machineId}, 5)`;

/**
 * The tag part `machine:<name>` matched, as `Resource.tagOf` made it: lowercase, whitespace as dashes, other
 * characters dropped, no leading punctuation, at most 100 characters with the key.
 */
const oldMachineTag = (name: string) =>
  `left('machine:' || regexp_replace(regexp_replace(lower(trim(${name})), '\\s+', '-', 'g'), '[^a-z0-9:/._-]', '', 'g'), 100)`;

/** A client's slug made from its name, as `Resource.slugify` does; `client` when nothing of the name is left. */
const slugOf = (name: string) =>
  `coalesce(nullif(regexp_replace(left(trim(both '-' FROM regexp_replace(regexp_replace(lower(normalize(${name}, NFKD)), '[\\u0300-\\u036f]', '', 'g'), '[^a-z0-9]+', '-', 'g')), 63), '-+$', ''), ''), 'client')`;

/** Tags under agx hub's own keys, before 0.3 and now, which a client's own tags never hold. */
const reservedTag = (tag: string) =>
  `split_part(${tag}, ':', 1) IN ('harness', 'harness-name', 'harness-def', 'machine', 'client')`;

/**
 * The statements that copy what is in use into the new schema (step 3), in an order every foreign key holds. Rows
 * deleted before (`deleted_at`), and rows hanging off them, are left behind.
 */
const copy = [
  // Live rows of the soft-deleted tables, and what each machine becomes.
  `CREATE TEMPORARY TABLE live_resources ON COMMIT DROP AS
   SELECT * FROM ${old("resources")} WHERE deleted_at IS NULL`,
  `CREATE TEMPORARY TABLE live_bundles ON COMMIT DROP AS SELECT * FROM ${old("bundles")} WHERE deleted_at IS NULL`,
  `CREATE TEMPORARY TABLE live_sources ON COMMIT DROP AS
   SELECT * FROM ${old("skill_sources")} WHERE deleted_at IS NULL`,
  `CREATE TEMPORARY TABLE live_credentials ON COMMIT DROP AS
   SELECT c.* FROM ${old("upstream_credentials")} c
   WHERE c.deleted_at IS NULL AND c.sealed IS NOT NULL
     AND (c.resource_key IS NULL OR c.resource_key IN (SELECT key FROM live_resources))
     AND (c.team_id IS NULL OR c.team_id IN (SELECT id FROM teams))`,
  `CREATE TEMPORARY TABLE machine_clients ON COMMIT DROP AS
   SELECT m.id AS machine_id, ${clientIdOf("m.id")} AS client_id, m.organization_id, m.user_id, m.name, m.created_at,
          m.updated_at, m.tags, ${oldMachineTag("m.name")} AS old_tag, ${slugOf("m.name")} AS base_slug,
          row_number() OVER (PARTITION BY m.user_id, ${slugOf("m.name")} ORDER BY m.created_at, m.id) AS slug_rank
   FROM ${old("machines")} m
   WHERE m.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM members mb WHERE mb.organization_id = m.organization_id AND mb.user_id = m.user_id)`,
  // A rule matched a machine's name by its tag; it names the client\'s slug now. Org and team rules matched every
  // member's machine of a name, so one tag maps to one slug: the one the name makes.
  `CREATE TEMPORARY TABLE tag_renames ON COMMIT DROP AS
   SELECT DISTINCT old_tag AS from_tag, 'client:' || base_slug AS to_tag FROM machine_clients`,

  "INSERT INTO blobs (hash, size, content, created_at, updated_at) SELECT hash, size, content, created_at, updated_at FROM " +
    old("blobs"),
  `INSERT INTO blob_chunks (upload_id, seq, blob_hash, content, created_at, updated_at)
   SELECT upload_id, seq, blob_hash, content, created_at, updated_at FROM ${old("blob_chunks")}
   WHERE blob_hash IS NOT NULL`,

  // Clients: a machine with the settings its tokens and grants each had, merged: every tag, search when any
  // searched, manage when any managed.
  `INSERT INTO clients (id, organization_id, user_id, slug, name, tags, tool_loading, manage, created_at, updated_at)
   SELECT mc.client_id, mc.organization_id, mc.user_id,
          left(mc.base_slug, 63 - CASE WHEN mc.slug_rank = 1 THEN 0 ELSE length(mc.slug_rank::text) + 1 END)
            || CASE WHEN mc.slug_rank = 1 THEN '' ELSE '-' || mc.slug_rank END,
          mc.name,
          coalesce((
            SELECT jsonb_agg(DISTINCT tag ORDER BY tag) FROM (
              SELECT jsonb_array_elements_text(mc.tags) AS tag
              UNION SELECT jsonb_array_elements_text(t.tags) FROM ${old("api_tokens")} t
                WHERE t.machine_id = mc.machine_id AND t.revoked_at IS NULL
              UNION SELECT jsonb_array_elements_text(g.tags) FROM ${old("oauth_grant_settings")} g
                WHERE g.machine_id = mc.machine_id
            ) every_tag WHERE NOT ${reservedTag("tag")}
          ), '[]'::jsonb),
          CASE WHEN EXISTS (
            SELECT 1 FROM ${old("api_tokens")} t
            WHERE t.machine_id = mc.machine_id AND t.revoked_at IS NULL AND t.tool_loading = 'search'
          ) OR EXISTS (
            SELECT 1 FROM ${old("oauth_grant_settings")} g WHERE g.machine_id = mc.machine_id AND g.tool_loading = 'search'
          ) THEN 'search' ELSE 'native' END,
          EXISTS (
            SELECT 1 FROM ${old("api_tokens")} t WHERE t.machine_id = mc.machine_id AND t.revoked_at IS NULL AND t.manage
          ) OR EXISTS (
            SELECT 1 FROM oauth_access_tokens a
            WHERE a.reference_id = mc.machine_id AND a.scopes ? 'agx-hub:manage'
          ) OR EXISTS (
            SELECT 1 FROM oauth_consents c WHERE c.reference_id = mc.machine_id AND c.scopes ? 'agx-hub:manage'
          ),
          mc.created_at, mc.updated_at
   FROM machine_clients mc`,
  // A machine's OAuth grants are its client's now; grants of machines that went go too.
  ...["oauth_access_tokens", "oauth_refresh_tokens", "oauth_consents"].flatMap((table) => [
    `DELETE FROM ${table} WHERE reference_id IS NOT NULL
     AND reference_id NOT IN (SELECT machine_id FROM machine_clients)`,
    `UPDATE ${table} SET reference_id = ${clientIdOf("reference_id")}
     WHERE reference_id IN (SELECT machine_id FROM machine_clients)`,
  ]),
  `UPDATE oauth_access_tokens SET scopes = scopes - 'agx-hub:manage' WHERE scopes ? 'agx-hub:manage'`,
  `UPDATE oauth_refresh_tokens SET scopes = scopes - 'agx-hub:manage' WHERE scopes ? 'agx-hub:manage'`,
  `UPDATE oauth_consents SET scopes = scopes - 'agx-hub:manage' WHERE scopes ? 'agx-hub:manage'`,
  `UPDATE oauth_clients SET scopes = scopes - 'agx-hub:manage' WHERE scopes ? 'agx-hub:manage'`,

  // Only OAuth grants' contexts: the key \`oauth:<user>:<client>:<machine>[#<session>]\`, the session now the launch.
  `INSERT INTO mcp_contexts (id, user_id, client_id, credential, oauth_client_id, launch, context, tags, grants, harness,
                             agent_name, agent_version, updated_at)
   SELECT ${newId("ctx_")}, c.user_id, mc.client_id, 'oauth', parts.oauth_client_id, parts.launch, c.context, c.tags,
          c.grants, c.harness, c.client_name, c.client_version, c.updated_at
   FROM ${old("mcp_contexts")} c
   CROSS JOIN LATERAL (
     SELECT split_part(split_part(c.key, '#', 1), ':', 3) AS oauth_client_id,
            split_part(split_part(c.key, '#', 1), ':', 4) AS machine_id,
            nullif(substr(c.key, length(split_part(c.key, '#', 1)) + 2), '') AS launch
   ) parts
   JOIN machine_clients mc ON mc.machine_id = parts.machine_id AND mc.user_id = c.user_id
   WHERE c.key LIKE 'oauth:%' AND EXISTS (SELECT 1 FROM oauth_clients o WHERE o.client_id = parts.oauth_client_id)`,

  `INSERT INTO used_totp_codes (user_id, code, expires_at) SELECT user_id, code, expires_at FROM ${old("used_totp_codes")}`,

  `INSERT INTO resources
     (organization_id, id, kind, name, description, spec, tags, owner_user_id, draft, created_at, updated_at)
   SELECT organization_id, id,
          CASE kind WHEN 'McpServer' THEN 'mcp_server' ELSE lower(kind) END,
          name, description, spec, tags, owner_user_id, draft, created_at, updated_at
   FROM live_resources`,
  `INSERT INTO instruction_versions
     (organization_id, resource_id, version, name, description, content, sort_order, author_id, author_name, message,
      created_at)
   SELECT r.organization_id, r.id, v.version, v.name, v.description, v.content, v.sort_order, v.author_id,
          v.author_name, v.message, v.created_at
   FROM ${old("instruction_versions")} v JOIN live_resources r ON r.key = v.resource_key`,
  `INSERT INTO bundles (organization_id, id, name, description, created_at, updated_at)
   SELECT organization_id, id, name, description, created_at, updated_at FROM live_bundles`,
  `INSERT INTO bundle_items (organization_id, bundle_id, position, resource_id, connection_name, child_bundle_id, tag)
   SELECT i.organization_id, i.bundle_id, i.position, i.resource_id, i.connection_name, i.child_bundle_id, i.tag
   FROM ${old("bundle_items")} i
   WHERE i.bundle_key IN (SELECT key FROM live_bundles)
     AND (i.resource_key IS NULL OR i.resource_key IN (SELECT key FROM live_resources))
     AND (i.child_bundle_key IS NULL OR i.child_bundle_key IN (SELECT key FROM live_bundles))`,

  // Rules keep their \`seq\`, which orders them.
  `INSERT INTO rules
     (id, seq, organization_id, owner, team_id, user_id, conditions, action, mode, tighten, expires_at, created_at,
      updated_at)
   OVERRIDING SYSTEM VALUE
   SELECT r.id, r.seq, r.organization_id, lower(r.owner), r.team_id, r.user_id,
          CASE WHEN r.conditions ? 'tags' THEN jsonb_set(r.conditions, '{tags}', (
            SELECT coalesce(jsonb_agg(DISTINCT renamed ORDER BY renamed), '[]'::jsonb) FROM (
              SELECT (CASE
                WHEN tag LIKE 'harness-name:%' THEN 'harness-def:' || substr(tag, 14)
                WHEN tag LIKE 'machine:%' THEN coalesce(
                  (SELECT to_tag FROM tag_renames WHERE from_tag = tag LIMIT 1),
                  'client:' || ${slugOf("substr(tag, 9)")}
                )
                ELSE tag
              END) COLLATE "C" AS renamed
              FROM jsonb_array_elements_text(r.conditions -> 'tags') tag
            ) renamed_tags
          )) ELSE r.conditions END,
          r.action, r.mode, r.tighten, r.expires_at, r.created_at, r.updated_at
   FROM ${old("rules")} r
   WHERE r.deleted_at IS NULL AND (r.team_id IS NULL OR r.team_id IN (SELECT id FROM teams))
     AND (r.user_id IS NULL OR EXISTS (
       SELECT 1 FROM members m WHERE m.organization_id = r.organization_id AND m.user_id = r.user_id
     ))
   ORDER BY r.seq
   ON CONFLICT DO NOTHING`,
  `SELECT setval(pg_get_serial_sequence('rules', 'seq'), greatest((SELECT max(seq) FROM rules), 1))`,
  `INSERT INTO rule_targets (organization_id, rule_id, position, resource_id, connection_name, bundle_id, tag)
   SELECT t.organization_id, t.rule_id, t.position, t.resource_id, t.connection_name, t.bundle_id, t.tag
   FROM ${old("rule_targets")} t
   WHERE t.rule_id IN (SELECT id FROM rules)
     AND (t.resource_key IS NULL OR t.resource_key IN (SELECT key FROM live_resources))
     AND (t.bundle_key IS NULL OR t.bundle_key IN (SELECT key FROM live_bundles))`,
  "DELETE FROM rules r WHERE NOT EXISTS (SELECT 1 FROM rule_targets t WHERE t.rule_id = r.id)",
  `INSERT INTO config_revisions (organization_id, revision, updated_at)
   SELECT organization_id, revision + 1, updated_at FROM ${old("config_revisions")}
   ON CONFLICT (organization_id) DO UPDATE SET revision = greatest(config_revisions.revision, excluded.revision)`,

  `INSERT INTO upstream_credentials
     (id, organization_id, owner, user_id, team_id, resource_id, connection_name, auth_method, position, name, kind,
      sealed, header_names, oauth_state, created_at, updated_at)
   SELECT id, organization_id, lower(owner), user_id, team_id, resource_id, connection_name, auth_method, position, name,
          kind, sealed, header_names, oauth_state, created_at, updated_at
   FROM live_credentials`,
  `INSERT INTO upstream_server_secrets (organization_id, resource_id, method_key, sealed, updated_at)
   SELECT s.organization_id, s.resource_id, s.method_key, s.sealed, s.updated_at
   FROM ${old("upstream_server_secrets")} s WHERE s.resource_key IN (SELECT key FROM live_resources)`,
  `INSERT INTO upstream_oauth_clients
     (organization_id, resource_id, user_id, issuer, redirect_uri, sealed, granted_at, created_at, updated_at)
   SELECT c.organization_id, c.resource_id, c.user_id, c.issuer, c.redirect_uri, c.sealed, c.granted_at, c.created_at,
          c.updated_at
   FROM ${old("upstream_oauth_clients")} c WHERE c.resource_key IN (SELECT key FROM live_resources)`,

  // The audit log keeps every call, with the name its client (a machine then) has now, or had when deleted. What
  // was \`harness_name\` is a harness definition when it is a launcher's token, else the agent's own name.
  `INSERT INTO audit_events
     (id, organization_id, user_id, client_id, client_name, harness, harness_definition, agent_name, agent_version,
      launch, resource_id, tool, outcome, duration_ms, created_at)
   OVERRIDING SYSTEM VALUE
   SELECT c.id, c.organization_id, c.user_id,
          CASE WHEN c.machine_id IS NULL THEN NULL ELSE ${clientIdOf("c.machine_id")} END, m.name, c.harness,
          CASE WHEN c.harness_name ~ '^[a-z0-9][a-z0-9._-]{0,63}$' AND c.harness_name IS DISTINCT FROM c.harness
               THEN c.harness_name END,
          CASE WHEN c.harness_name ~ '^[a-z0-9][a-z0-9._-]{0,63}$' AND c.harness_name IS DISTINCT FROM c.harness
               THEN NULL ELSE c.harness_name END,
          c.client_version, c.session, c.resource_id, c.tool, c.outcome, c.duration_ms, c.created_at
   FROM ${old("tool_calls")} c LEFT JOIN ${old("machines")} m ON m.id = c.machine_id`,
  `SELECT setval(pg_get_serial_sequence('audit_events', 'id'), greatest((SELECT max(id) FROM audit_events), 1))`,

  `INSERT INTO skill_sources
     (organization_id, id, kind, name, owner_user_id, repository_url, subpath, policy, ref, credential_id,
      locked_commit, latest_commit, last_checked_at, last_check_error, created_at, updated_at)
   SELECT s.organization_id, s.id, s.kind, s.name, s.owner_user_id, s.repository_url, s.subpath, s.policy, s.ref,
          (SELECT c.id FROM live_credentials c WHERE c.id = s.credential_id), s.locked_commit, s.latest_commit,
          s.last_checked_at, s.last_check_error, s.created_at, s.updated_at
   FROM live_sources s`,
  `INSERT INTO skill_imports
     (organization_id, source_id, commit_sha, seq, resolved_ref, problems, author_id, author_name, message, imported_at)
   OVERRIDING SYSTEM VALUE
   SELECT s.organization_id, s.id, i.commit_sha, i.seq, i.resolved_ref, i.problems, i.author_id, i.author_name,
          i.message, i.imported_at
   FROM ${old("skill_imports")} i JOIN live_sources s ON s.key = i.source_key`,
  `SELECT setval(pg_get_serial_sequence('skill_imports', 'seq'), greatest((SELECT max(seq) FROM skill_imports), 1))`,
  `INSERT INTO skill_versions
     (organization_id, source_id, commit_sha, skill_name, path, manifest_hash, description, frontmatter, file_count,
      total_size, origin_source_id, origin_skill_name, origin_commit)
   SELECT s.organization_id, s.id, v.commit_sha, v.skill_name, v.path, v.manifest_hash, v.description, v.frontmatter,
          v.file_count, v.total_size, v.origin_source_id, v.origin_skill_name, v.origin_commit
   FROM ${old("skill_versions")} v JOIN live_sources s ON s.key = v.source_key`,

  // Signed with the old auth secret: everyone signs in again.
  "DELETE FROM sessions",
  "DELETE FROM verifications",
];

const Sealed = Schema.Struct({ record: Schema.String, sealed: Schema.Uint8Array, id: Schema.String });

/** Every value sealed with the master key, with the record it was sealed under (`Encryption`): table, key, record. */
const sealedValues = [
  ["upstream_credentials", "id", "'credential:' || id"],
  [
    "upstream_server_secrets",
    "organization_id || '/' || resource_id || '/' || method_key",
    "'server-secret:' || organization_id || ':' || resource_id",
  ],
  [
    "upstream_oauth_clients",
    "organization_id || '/' || resource_id || '/' || user_id",
    "'oauth-client:' || organization_id || ':' || user_id || ':' || resource_id",
  ],
] as const;

const encryptionWith = (key: MasterKey.MasterKey["Service"]) =>
  Encryption.make().pipe(
    Effect.provideService(MasterKey.MasterKey, key),
    Effect.provide(Aead.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))),
  );

/** Better Auth's encryption of its own secrets, the one third-party call the upgrade makes. */
const reencryptAuth = (from: string, to: string, data: string) =>
  Effect.tryPromise({
    try: () => symmetricDecrypt({ key: from, data }).then((plain) => symmetricEncrypt({ key: to, data: plain })),
    catch: (cause) => new UpgradeFailed({ step: "re-encrypt a value of Better Auth's", cause }),
  });

const step =
  (name: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, UpgradeFailed, R> =>
    Effect.mapError(effect, (cause) => new UpgradeFailed({ step: name, cause }));

/** Upgrades the database, in one transaction (see the module's comment). */
export const upgrade = Effect.fn("Upgrade.upgrade")(function* (secrets: Secrets) {
  const sql = yield* SqlClient.SqlClient;
  const oldKey = yield* MasterKey.fromBytes(secrets.masterKey).pipe(step("read AGX_HUB_MASTER_KEY"));
  const newKey = yield* MasterKey.fromBytes(yield* RootSecret.derive(secrets.secret, "encryption")).pipe(
    step("derive the new master key"),
  );
  const oldEncryption = yield* encryptionWith(oldKey);
  const newEncryption = yield* encryptionWith(newKey);
  const oldAuthSecret = Redacted.value(secrets.authSecret);
  const newAuthSecret = Base64Url.encode(yield* RootSecret.derive(secrets.secret, "better-auth"));

  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        for (const statement of moveAside) {
          yield* sql.unsafe(statement).pipe(step(`move the old tables aside: ${statement.slice(0, 60)}`));
        }
        yield* Database.migrate.pipe(step("create the new schema"));
        for (const statement of copy) {
          yield* sql.unsafe(statement).pipe(step(`copy: ${statement.replaceAll(/\s+/g, " ").slice(0, 80)}`));
        }

        for (const [table, key, record] of sealedValues) {
          const rows = yield* sql
            .unsafe<{ id: string; record: string; sealed: Uint8Array }>(
              `SELECT ${key} AS id, ${record} AS record, sealed FROM ${table}`,
            )
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Sealed))), step(`read ${table}`));
          for (const row of rows) {
            const plain = yield* oldEncryption
              .decryptString(row.sealed, row.record)
              .pipe(step(`open ${table} ${row.id} with AGX_HUB_MASTER_KEY`));
            const sealed = yield* newEncryption.encryptString(plain, row.record).pipe(step(`seal ${table} ${row.id}`));
            yield* sql
              .unsafe(`UPDATE ${table} SET sealed = $1 WHERE ${key} = $2`, [sealed, row.id])
              .pipe(step(`write ${table} ${row.id}`));
          }
        }

        const factors = yield* sql<{ id: string; secret: string; backup_codes: string }>`
        SELECT id, secret, backup_codes FROM two_factors
      `.pipe(step("read second factors"));
        for (const factor of factors) {
          const secret = yield* reencryptAuth(oldAuthSecret, newAuthSecret, factor.secret);
          const backupCodes = yield* reencryptAuth(oldAuthSecret, newAuthSecret, factor.backup_codes);
          yield* sql`UPDATE two_factors SET secret = ${secret}, backup_codes = ${backupCodes} WHERE id = ${factor.id}`.pipe(
            step("write a second factor"),
          );
        }
        const oauthClients = yield* sql<{ id: string; client_secret: string }>`
        SELECT id, client_secret FROM oauth_clients WHERE client_secret IS NOT NULL
      `.pipe(step("read OAuth clients' secrets"));
        for (const client of oauthClients) {
          const clientSecret = yield* reencryptAuth(oldAuthSecret, newAuthSecret, client.client_secret);
          yield* sql`UPDATE oauth_clients SET client_secret = ${clientSecret} WHERE id = ${client.id}`.pipe(
            step("write an OAuth client's secret"),
          );
        }

        yield* sql.unsafe(`DROP SCHEMA ${oldSchema} CASCADE`).pipe(step("drop the old tables"));
      }),
    )
    .pipe(Effect.catchTag("SqlError", (cause) => Effect.fail(new UpgradeFailed({ step: "commit", cause }))));
});
