import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { migrateTables } from "../src/AuthLive.ts";
import { AuthConfigTest } from "../src/AuthConfigTest.ts";
import * as Database from "../src/Database.ts";
import * as FreshDatabase from "./FreshDatabase.ts";
import * as Migrations from "../src/Migrations.ts";

const recordedMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ migration_id: number; name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => `${row.migration_id} ${row.name}`);
});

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
        yield* migrateTables().pipe(Effect.provide(AuthConfigTest()));
        expect(yield* schemaObjects).toEqual(before);
      }),
    );
  });
});
