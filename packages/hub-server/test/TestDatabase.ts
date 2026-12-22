import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { inject } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as FreshDatabase from "./FreshDatabase.ts";

/** The migrated data directory the global setup dumped, read once per worker. */
const migratedDataDir = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file: string = inject(FreshDatabase.migratedDataDirKey);
      return new Blob([yield* fs.readFile(file)]);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  ),
);

/**
 * A fresh in-memory PostgreSQL (PGlite, compiled to wasm) per build, started from the migrated data directory of the
 * global setup (`GlobalSetup.ts`), so tests run the real schema and SQL without a database server or migrating each
 * time. Kept out of `src` so the server does not ship PGlite.
 */
export const layer: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError | PlatformError.PlatformError> = Layer.unwrap(
  Effect.map(migratedDataDir, (loadDataDir) =>
    PgliteClient.layer({ loadDataDir, extensions: FreshDatabase.extensions }),
  ),
);
