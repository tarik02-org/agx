import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Auth from "../src/Auth.ts";
import * as AuthConfig from "../src/AuthConfig.ts";
import * as Database from "../src/Database.ts";
import * as FreshDatabase from "./FreshDatabase.ts";
import * as Migrations from "../src/Migrations.ts";

/** Better Auth's table names before the migrations renamed them. */
const legacyTables = [
  "user",
  "session",
  "account",
  "verification",
  "organization",
  "member",
  "invitation",
  "team",
  "teamMember",
  "passkey",
  "twoFactor",
  "oauthClient",
  "oauthAccessToken",
  "oauthRefreshToken",
  "oauthConsent",
  "oauthResource",
  "oauthClientResource",
  "oauthClientAssertion",
];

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
    ORDER BY item
  `;
  return rows.map((row) => row.item);
});

const recordedMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ migration_id: number; name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => `${row.migration_id} ${row.name}`);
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

/** A database as the migrations 0001 to 0009 left it, before they were squashed (`fixtures/`). */
const loadSchemaBeforeSquash = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const script = yield* fs.readFileString(path.join(import.meta.dirname, "fixtures", "schema-before-squash.sql"));
  yield* execute(script);
}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

/** A new, empty in-memory PostgreSQL each time it is provided: `fresh`, as Effect shares a layer between provides. */
const layerEmpty = Layer.fresh(Layer.merge(AuthConfig.layerTest(), PgliteClient.layer()));

/** The schema `Auth.migrate` makes of an empty database. */
const freshSchema = Effect.gen(function* () {
  yield* Auth.migrate();
  return yield* schemaOf;
}).pipe(Effect.provide(layerEmpty));

describe("Database", () => {
  it.layer(FreshDatabase.layer)((it) => {
    it.effect("applies every migration to an empty PGlite", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        expect(yield* recordedMigrations).toEqual(
          Object.keys(Migrations.migrations).map((key) => `${Number(key.slice(0, 4))} ${key.slice(5)}`),
        );
        const tables = yield* sql<{ table_name: string }>`
          SELECT table_name FROM information_schema.tables WHERE table_name = 'blobs'
        `;
        expect(tables).toHaveLength(1);
      }),
    );

    it.effect("runs nothing the second time", () =>
      Effect.gen(function* () {
        expect(yield* Database.migrate).toEqual([]);
      }),
    );

    it.effect("names every table, column, constraint and index in snake_case", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const names = yield* sql<{ name: string }>`
          SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'
          UNION ALL SELECT column_name FROM information_schema.columns WHERE table_schema = 'public'
          UNION ALL SELECT conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
            WHERE n.nspname = 'public'
          UNION ALL SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
        `;
        expect(names.map((row) => row.name).filter((name) => !/^[a-z][a-z0-9_]*$/.test(name))).toEqual([]);
        const legacy = yield* sql`
          SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name IN ${sql.in(legacyTables)}
        `;
        expect(legacy).toEqual([]);
      }),
    );

    it.effect("keeps updated_at by trigger on every table that has one", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const untriggered = yield* sql`
          SELECT c.table_name FROM information_schema.columns c
          WHERE c.table_schema = 'public' AND c.column_name = 'updated_at' AND NOT EXISTS (
            SELECT 1 FROM information_schema.triggers t
            WHERE t.event_object_table = c.table_name AND t.trigger_name = c.table_name || '_updated_at'
              AND t.event_manipulation = 'UPDATE' AND t.action_timing = 'BEFORE'
          )
        `;
        expect(untriggered).toEqual([]);
        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('o-touch', 'Old', 'touch', now())`;
        yield* sql`UPDATE organizations SET updated_at = '2000-01-01', name = 'New' WHERE id = 'o-touch'`;
        const [touched] = yield* sql<{ recent: boolean }>`
          SELECT updated_at > now() - interval '1 minute' AS recent FROM organizations WHERE id = 'o-touch'
        `;
        expect(touched?.recent).toBe(true);
      }),
    );

    it.effect("leaves Better Auth nothing to create under agx hub's names", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const schemaObjects = sql<{ name: string }>`
          SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = 'public'
          UNION ALL SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
          ORDER BY name
        `;
        const before = yield* schemaObjects;
        yield* Auth.migrateTables().pipe(Effect.provide(AuthConfig.layerTest()));
        expect(yield* schemaObjects).toEqual(before);
      }),
    );
  });

  describe("squashed migrations", () => {
    it.effect(
      "skip the baseline on a database migrated before the squash, keeping its rows and ending up like a fresh one",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* loadSchemaBeforeSquash;
          const before = yield* recordedMigrations;
          expect(before).toHaveLength(Migrations.baseline);
          yield* sql`
            INSERT INTO users (id, name, email, email_verified, two_factor_enabled, created_at, updated_at)
            VALUES ('u1', 'Olivia', 'olivia@example.com', true, true, now(), now())
          `;
          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('o1', 'Acme', 'acme', now())`;
          yield* sql`
            INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('m1', 'o1', 'u1', 'owner', now())
          `;
          yield* sql`
            INSERT INTO teams (id, name, organization_id, member_count, created_at) VALUES ('t1', 'Backend', 'o1', 1, now())
          `;
          yield* sql`INSERT INTO machines (id, user_id, name, organization_id) VALUES ('mch_1', 'u1', 'Laptop', 'o1')`;
          yield* sql`
            INSERT INTO resources (organization_id, id, kind, name, spec)
            VALUES ('o1', 'notes', 'Instructions', 'Notes', '{"_tag": "Instructions", "content": "Be brief"}'::jsonb)
          `;
          yield* sql`
            INSERT INTO rules (id, organization_id, owner, team_id, action, mode)
            VALUES ('rul_1', 'o1', 'Team', 't1', 'add', 'default')
          `;
          yield* sql`
            INSERT INTO rule_targets (organization_id, rule_id, position, resource_id) VALUES ('o1', 'rul_1', 0, 'notes')
          `;
          yield* sql`
            INSERT INTO tool_calls (organization_id, user_id, machine_id, tool, outcome, duration_ms, harness)
            VALUES ('o1', 'u1', 'mch_1', 'hub_list', 'ok', 12, 'codex')
          `;

          yield* Auth.migrate();

          expect(yield* recordedMigrations).toEqual(before);
          expect(yield* sql`SELECT id, email, email_verified FROM users`).toEqual([
            { id: "u1", email: "olivia@example.com", email_verified: true },
          ]);
          expect(yield* sql`SELECT organization_id, user_id, role FROM members`).toEqual([
            { organization_id: "o1", user_id: "u1", role: "owner" },
          ]);
          expect(yield* sql`SELECT rule_id, resource_id, resource_key IS NOT NULL AS keyed FROM rule_targets`).toEqual([
            { rule_id: "rul_1", resource_id: "notes", keyed: true },
          ]);
          expect(yield* sql`SELECT tool, harness FROM tool_calls`).toEqual([{ tool: "hub_list", harness: "codex" }]);
          // The configuration revision trigger still counts writes.
          const [revision] = yield* sql<{ revision: string }>`
            SELECT revision::text AS revision FROM config_revisions WHERE organization_id = 'o1'
          `;
          expect(Number(revision?.revision)).toBeGreaterThan(0);

          expect(yield* schemaOf).toEqual(yield* freshSchema);
        }).pipe(Effect.provide(layerEmpty)),
      120_000,
    );

    it.effect(
      "refuse a database that ran only some of the migrations before the squash, changing nothing",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* execute(`
            CREATE TABLE effect_sql_migrations (
              migration_id integer PRIMARY KEY,
              created_at timestamptz NOT NULL DEFAULT now(),
              name text NOT NULL
            );
            INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'Baseline'), (2, 'RenameToAgxHub');
            CREATE TABLE "user" (id text PRIMARY KEY);
          `);
          const error = yield* Effect.flip(Auth.migrate());
          expect(error._tag).toBe("MigrationError");
          expect(error.message).toContain("last migration is 2");
          const [created] = yield* sql<{ found: boolean }>`
            SELECT to_regclass('public.users') IS NOT NULL OR to_regclass('public.blobs') IS NOT NULL AS found
          `;
          expect(created?.found).toBe(false);
        }).pipe(Effect.provide(layerEmpty)),
      60_000,
    );

    it.effect(
      "refuse Better Auth's tables from before the migrations without any migration recorded",
      () =>
        Effect.gen(function* () {
          yield* execute(`CREATE TABLE "user" (id text PRIMARY KEY)`);
          const error = yield* Effect.flip(Auth.migrate());
          expect(error._tag).toBe("MigrationError");
        }).pipe(Effect.provide(layerEmpty)),
      60_000,
    );
  });
});
