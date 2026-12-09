import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import * as Layer from "effect/Layer";
import type * as Migrator from "effect/sql/Migrator";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Auth from "../src/Auth.ts";
import { layerMigrations } from "../src/AuthLive.ts";
import { AuthConfigTest } from "../src/AuthConfigTest.ts";

/**
 * A new in-memory PostgreSQL (PGlite, compiled to wasm) migrated from empty: Better Auth's tables first, then the
 * Effect migrations. Kept apart from `TestDatabase`, which reads what the global setup provides, so the global setup
 * can build this outside a test worker.
 */
export const layer: Layer.Layer<
  PgliteClient.PgliteClient | SqlClient.SqlClient,
  Migrator.MigrationError | SqlError.SqlError | Auth.AuthError
> = layerMigrations.pipe(Layer.provide(AuthConfigTest()), Layer.provideMerge(PgliteClient.layer()));

/**
 * The key the global setup provides the migrated data directory's file under (`project.provide`, `inject`). Vitest
 * types those keys by its `ProvidedContext`, which this package cannot augment: vite-plus bundles Vitest, and
 * `vitest` does not resolve here.
 */
// SAFETY: only `project.provide` and `inject` take it, which pass the value through untyped.
export const migratedDataDirKey: never = "migratedDataDir" as never;
