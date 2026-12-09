import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { describe, expect, it } from "@effect/vitest";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import * as Aead from "effect/crypto/Aead";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Upgrade from "../scripts/Upgrade.ts";
import { migrate } from "../src/AuthLive.ts";
import { AuthConfigTest } from "../src/AuthConfigTest.ts";
import { makeEncryption } from "../src/EncryptionLive.ts";
import * as MasterKey from "../src/MasterKey.ts";
import * as RootSecret from "../src/RootSecret.ts";

/** A failed setup step in a test. */
class FixtureError extends Schema.TaggedError<FixtureError>()("FixtureError", {
  step: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * Everything of the `public` schema a migration decides, one line per object, sorted: tables and sequences, columns in
 * order with their types, defaults, identity and nullability, constraints, indexes, triggers and functions, each as
 * PostgreSQL prints its definition back.
 */
const schemaOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ item: string }>`
    SELECT 'relation ' || c.relname || ' ' || c.relkind::text AS item
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'S', 'v', 'm')
    UNION ALL
    SELECT 'column ' || c.relname || ' #' || row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum) || ' '
      || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
      || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
      || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
      || CASE WHEN a.attidentity <> '' THEN ' identity ' || a.attidentity::text ELSE '' END
      || CASE WHEN a.attgenerated <> '' THEN ' generated ' || a.attgenerated::text ELSE '' END
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'constraint ' || c.conrelid::regclass::text || ' ' || c.conname || ' ' || pg_get_constraintdef(c.oid)
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public'
    UNION ALL
    SELECT 'index ' || indexname || ' ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL
    SELECT 'trigger ' || t.tgname || ' ' || pg_get_triggerdef(t.oid)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal
    UNION ALL
    SELECT 'function ' || p.proname || ' ' || pg_get_functiondef(p.oid)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
    UNION ALL
    SELECT 'sequence ' || c.relname || ' ' || s.seqstart || ' ' || s.seqincrement || ' ' || s.seqcache
    FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
    UNION ALL
    SELECT 'schema ' || nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
    ORDER BY item
  `;
  return rows.map((row) => row.item);
});

/** Runs the statements of a SQL script, as psql would, on the PGlite. */
const execute = (script: string) =>
  Effect.gen(function* () {
    const client = yield* PgliteClient.PgliteClient;
    yield* Effect.tryPromise({
      try: () => client.pglite.exec(script),
      catch: (cause) => new FixtureError({ step: "execute", cause }),
    });
  });

/** A database as agx hub before 0.3 left it (`fixtures/schema-0.2.sql`). */
const loadSchemaBefore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* execute(yield* fs.readFileString(path.join(import.meta.dirname, "fixtures", "schema-0.2.sql")));
}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

/** A new, empty in-memory PostgreSQL each time it is provided: `fresh`, as Effect shares a layer between provides. */
const layerEmpty = Layer.fresh(Layer.merge(AuthConfigTest(), PgliteClient.layer()));

/** The schema `AuthLive.migrate` makes of an empty database. */
const freshSchema = Effect.gen(function* () {
  yield* migrate();
  return yield* schemaOf;
}).pipe(Effect.provide(layerEmpty));

const oldMasterKey = new Uint8Array(32).fill(9);
const oldAuthSecret = "the-old-auth-secret-of-more-than-32-characters";
const secrets: Upgrade.Secrets = {
  masterKey: oldMasterKey,
  authSecret: Redacted.make(oldAuthSecret),
  secret: Redacted.make("the-one-new-secret-of-more-than-32-characters"),
};

const encryptionWith = (bytes: Uint8Array) =>
  Effect.flatMap(MasterKey.fromBytes(bytes), (key) =>
    makeEncryption().pipe(
      Effect.provideService(MasterKey.MasterKey, key),
      Effect.provide(Aead.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))),
    ),
  );

const promise = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new FixtureError({ step, cause }) });

/** Rows of everything the upgrade carries over, and of what it leaves behind, in the old schema. */
const seedOld = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sealOld = yield* encryptionWith(oldMasterKey);
  yield* sql`
    INSERT INTO users (id, name, email, email_verified, two_factor_enabled, created_at, updated_at)
    VALUES ('u1', 'Olivia', 'olivia@example.com', true, true, now(), now())
  `;
  yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('o1', 'Acme', 'acme', now())`;
  yield* sql`
    INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('m1', 'o1', 'u1', 'owner', now())
  `;
  yield* sql`
    INSERT INTO teams (id, name, organization_id, member_count, created_at, deleted_at)
    VALUES ('t1', 'Backend', 'o1', 1, now(), NULL), ('t2', 'Gone', 'o1', 0, now(), now())
  `;
  yield* sql`
    INSERT INTO team_members (id, team_id, user_id, created_at) VALUES ('tm1', 't1', 'u1', now())
  `;
  yield* sql`
    INSERT INTO machines (id, user_id, name, organization_id, tags, deleted_at)
    VALUES ('mch_AAAAAAAAAAAAAAAAAAAAAA', 'u1', 'Work Laptop', 'o1', '["work"]', NULL),
           ('mch_BBBBBBBBBBBBBBBBBBBBBB', 'u1', 'Old Box', 'o1', '[]', now())
  `;
  yield* sql`
    INSERT INTO api_tokens (id, user_id, machine_id, name, prefix, secret_hash, manage, tool_loading, tags)
    VALUES ('tok_1', 'u1', 'mch_AAAAAAAAAAAAAAAAAAAAAA', 'codex', 'bk_abcdef', ${"a".repeat(64)}, true, 'search',
            '["ci", "machine:spoofed"]')
  `;
  yield* sql`
    INSERT INTO oauth_clients (id, client_id, client_secret, redirect_uris, name, scopes)
    VALUES ('oc1', 'harness', ${yield* promise("seal a client secret", () =>
      symmetricEncrypt({ key: oldAuthSecret, data: "client-secret" }),
    )}, '[]', 'Claude Code', '["openid", "agx-hub:manage"]')
  `;
  yield* sql`
    INSERT INTO oauth_consents (id, client_id, user_id, reference_id, scopes, created_at, updated_at)
    VALUES ('cs1', 'harness', 'u1', 'mch_AAAAAAAAAAAAAAAAAAAAAA', '["openid"]', now(), now())
  `;
  yield* sql`
    INSERT INTO oauth_access_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
    VALUES ('at1', 'stored-token', 'harness', 'u1', 'mch_AAAAAAAAAAAAAAAAAAAAAA', '["openid"]', now(),
            now() + interval '1 hour'),
           ('at2', 'gone-token', 'harness', 'u1', 'mch_BBBBBBBBBBBBBBBBBBBBBB', '["openid"]', now(),
            now() + interval '1 hour')
  `;
  yield* sql`
    INSERT INTO two_factors (id, secret, backup_codes, user_id)
    VALUES ('f1', ${yield* promise("seal a TOTP secret", () => symmetricEncrypt({ key: oldAuthSecret, data: "totp" }))},
            ${yield* promise("seal backup codes", () => symmetricEncrypt({ key: oldAuthSecret, data: '["a"]' }))},
            'u1')
  `;
  yield* sql`
    INSERT INTO resources (organization_id, id, kind, name, spec)
    VALUES ('o1', 'notes', 'Instructions', 'Notes', '{"_tag": "Instructions", "content": "Be brief", "order": 500}'),
           ('o1', 'srv', 'McpServer', 'Server', '{"_tag": "McpServer", "url": "https://mcp.example.com/mcp", "auth": []}')
  `;
  yield* sql`
    INSERT INTO resources (organization_id, id, kind, name, spec)
    VALUES ('o1', 'gone', 'Prompt', 'Gone', '{"_tag": "Prompt", "arguments": [], "template": "hi"}')
  `;
  yield* sql`
    INSERT INTO instruction_versions (resource_key, version, name, content, sort_order)
    SELECT key, 1, 'Notes', 'Be brief', 500 FROM resources WHERE id = 'notes'
  `;
  yield* sql`
    INSERT INTO rules (id, organization_id, owner, user_id, conditions, action, mode)
    VALUES ('rul_me', 'o1', 'User', 'u1', '{"tags": ["harness-name:codex-lb", "machine:work-laptop"]}', 'add',
            'default')
  `;
  yield* sql`
    INSERT INTO rules (id, organization_id, owner, team_id, action, mode)
    VALUES ('rul_team', 'o1', 'Team', 't1', 'add', 'enforce'), ('rul_gone', 'o1', 'Team', 't2', 'add', 'default')
  `;
  yield* sql`
    INSERT INTO rule_targets (organization_id, rule_id, position, resource_id)
    VALUES ('o1', 'rul_me', 0, 'notes'), ('o1', 'rul_me', 1, 'gone'), ('o1', 'rul_team', 0, 'srv'),
           ('o1', 'rul_gone', 0, 'notes')
  `;
  // Deleted after a rule named it, as deleting it in the web app did.
  yield* sql`UPDATE resources SET deleted_at = now() WHERE id = 'gone'`;
  const credential = yield* sealOld.encryptString('{"_tag":"Bearer","token":"t0p"}', "credential:crd_1");
  yield* sql`
    INSERT INTO upstream_credentials (id, organization_id, owner, name, kind, sealed)
    VALUES ('crd_1', 'o1', 'Org', 'Shared', 'bearer', ${credential})
  `;
  const connection = yield* sealOld.encryptString('{"_tag":"Bearer","token":"mine"}', "credential:crd_2");
  yield* sql`
    INSERT INTO upstream_credentials
      (id, organization_id, owner, user_id, resource_id, connection_name, auth_method, name, kind, sealed, position)
    VALUES ('crd_2', 'o1', 'User', 'u1', 'srv', 'default', 'bearer', 'Server', 'bearer', ${connection}, 0)
  `;
  const serverSecret = yield* sealOld.encryptString("s3cret", "server-secret:o1:srv");
  yield* sql`
    INSERT INTO upstream_server_secrets (organization_id, resource_id, method_key, sealed)
    VALUES ('o1', 'srv', 'oauth', ${serverSecret})
  `;
  yield* sql`
    INSERT INTO mcp_contexts (key, user_id, context, harness, client_name, client_version)
    VALUES ('oauth:u1:harness:mch_AAAAAAAAAAAAAAAAAAAAAA#launch-1', 'u1', '{"_tag": "None"}', 'claude-code',
            'Claude Code', '2.1.0'),
           ('token:tok_1', 'u1', '{"_tag": "None"}', NULL, NULL, NULL)
  `;
  yield* sql`
    INSERT INTO skill_sources (organization_id, id, name, kind) VALUES ('o1', 'mine', 'Mine', 'local')
  `;
  yield* sql`
    INSERT INTO skill_imports (organization_id, source_id, commit_sha, resolved_ref)
    VALUES ('o1', 'mine', ${"c".repeat(64)}, 'local')
  `;
  yield* sql`
    INSERT INTO skill_versions
      (organization_id, source_id, commit_sha, skill_name, path, manifest_hash, description, frontmatter, file_count,
       total_size)
    VALUES ('o1', 'mine', ${"c".repeat(64)}, 'review', 'review', ${"d".repeat(64)}, 'Reviews', '{}', 1, 10)
  `;
  yield* sql`
    INSERT INTO tool_calls (organization_id, user_id, machine_id, tool, outcome, duration_ms, harness, harness_name,
                            client_version, session)
    VALUES ('o1', 'u1', 'mch_AAAAAAAAAAAAAAAAAAAAAA', 'echo', 'ok', 12, 'codex', 'codex-lb', '0.40.0', 'launch-1'),
           ('o1', 'u1', 'mch_BBBBBBBBBBBBBBBBBBBBBB', 'echo', 'ok', 3, 'claude-code', 'Claude Code', '2.1.0', NULL)
  `;
});

describe("the upgrade to 0.3", () => {
  it.effect(
    "brings a database of before 0.3 to the schema of a fresh one, keeping what is in use, sealed with the new keys",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* loadSchemaBefore;
        yield* seedOld;

        yield* Upgrade.upgrade(secrets);

        expect(yield* schemaOf).toEqual(yield* freshSchema);
        expect(yield* sql`SELECT migration_id, name FROM effect_sql_migrations`).toEqual([
          { migration_id: 1, name: "Baseline" },
        ]);

        const client = "cli_AAAAAAAAAAAAAAAAAAAAAA";
        expect(yield* sql`SELECT id, slug, name, tags, tool_loading, manage FROM clients`).toEqual([
          {
            id: client,
            slug: "work-laptop",
            name: "Work Laptop",
            tags: ["ci", "work"],
            tool_loading: "search",
            manage: true,
          },
        ]);
        expect(yield* sql`SELECT id, reference_id, scopes FROM oauth_access_tokens`).toEqual([
          { id: "at1", reference_id: client, scopes: ["openid"] },
        ]);
        expect(yield* sql`SELECT reference_id FROM oauth_consents`).toEqual([{ reference_id: client }]);
        expect(yield* sql`SELECT count(*)::int AS count FROM api_tokens`).toEqual([{ count: 0 }]);
        expect(
          yield* sql`SELECT client_id, credential, oauth_client_id, launch, agent_name, agent_version FROM mcp_contexts`,
        ).toEqual([
          {
            client_id: client,
            credential: "oauth",
            oauth_client_id: "harness",
            launch: "launch-1",
            agent_name: "Claude Code",
            agent_version: "2.1.0",
          },
        ]);

        expect(yield* sql`SELECT id, kind FROM resources ORDER BY id`).toEqual([
          { id: "notes", kind: "instructions" },
          { id: "srv", kind: "mcp_server" },
        ]);
        expect(yield* sql`SELECT resource_id, version FROM instruction_versions`).toEqual([
          { resource_id: "notes", version: 1 },
        ]);
        expect(yield* sql`SELECT id, owner, conditions FROM rules ORDER BY id`).toEqual([
          { id: "rul_me", owner: "user", conditions: { tags: ["client:work-laptop", "harness-def:codex-lb"] } },
          { id: "rul_team", owner: "team", conditions: {} },
        ]);
        expect(yield* sql`SELECT rule_id, resource_id FROM rule_targets ORDER BY rule_id, position`).toEqual([
          { rule_id: "rul_me", resource_id: "notes" },
          { rule_id: "rul_team", resource_id: "srv" },
        ]);
        expect(yield* sql`SELECT id FROM teams`).toEqual([{ id: "t1" }]);
        expect(yield* sql`SELECT source_id, skill_name FROM skill_versions`).toEqual([
          { source_id: "mine", skill_name: "review" },
        ]);
        expect(
          yield* sql`
            SELECT client_id, client_name, harness, harness_definition, agent_name, agent_version, launch
            FROM audit_events ORDER BY id
          `,
        ).toEqual([
          {
            client_id: client,
            client_name: "Work Laptop",
            harness: "codex",
            harness_definition: "codex-lb",
            agent_name: null,
            agent_version: "0.40.0",
            launch: "launch-1",
          },
          {
            client_id: "cli_BBBBBBBBBBBBBBBBBBBBBB",
            client_name: "Old Box",
            harness: "claude-code",
            harness_definition: null,
            agent_name: "Claude Code",
            agent_version: "2.1.0",
            launch: null,
          },
        ]);

        // Sealed with the key derived from the new secret, under the same records.
        const open = yield* encryptionWith(yield* RootSecret.derive(secrets.secret, "encryption"));
        const sealed = yield* sql<{ id: string; owner: string; sealed: Uint8Array }>`
          SELECT id, owner, sealed FROM upstream_credentials ORDER BY id
        `;
        expect(sealed.map((row) => [row.id, row.owner])).toEqual([
          ["crd_1", "org"],
          ["crd_2", "user"],
        ]);
        const [shared, personal] = sealed;
        expect(yield* open.decryptString(shared?.sealed ?? new Uint8Array(), "credential:crd_1")).toContain("t0p");
        expect(yield* open.decryptString(personal?.sealed ?? new Uint8Array(), "credential:crd_2")).toContain("mine");
        const [secret] = yield* sql<{ sealed: Uint8Array }>`SELECT sealed FROM upstream_server_secrets`;
        expect(yield* open.decryptString(secret?.sealed ?? new Uint8Array(), "server-secret:o1:srv")).toBe("s3cret");

        // Better Auth's own: encrypted with the Better Auth secret derived from the new secret.
        const authSecret = Base64Url.encode(yield* RootSecret.derive(secrets.secret, "better-auth"));
        const [factor] = yield* sql<{ secret: string }>`SELECT secret FROM two_factors`;
        expect(yield* promise("open", () => symmetricDecrypt({ key: authSecret, data: factor?.secret ?? "" }))).toBe(
          "totp",
        );
        const [oauthClient] = yield* sql<{ client_secret: string }>`SELECT client_secret FROM oauth_clients`;
        expect(
          yield* promise("open", () => symmetricDecrypt({ key: authSecret, data: oauthClient?.client_secret ?? "" })),
        ).toBe("client-secret");

        // A server on the upgraded database migrates nothing more.
        yield* migrate();
        expect(yield* sql`SELECT migration_id FROM effect_sql_migrations`).toEqual([{ migration_id: 1 }]);
      }).pipe(Effect.provide(layerEmpty)),
    120_000,
  );
});
