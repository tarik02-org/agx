import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { TestProject } from "vite-plus/test/node";
import * as FreshDatabase from "./FreshDatabase.ts";

/**
 * Migrates one PGlite for the whole run and dumps its data directory, so the test databases load it instead of each
 * running every migration again.
 */
export default (project: TestProject) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectory({ prefix: "agx-hub-test-db-" });
    const dump = yield* Effect.gen(function* () {
      const client = yield* PgliteClient.PgliteClient;
      return yield* client.dumpDataDir("none");
    }).pipe(Effect.provide(FreshDatabase.layer));
    const file = `${directory}/migrated.tar`;
    yield* fs.writeFile(file, new Uint8Array(yield* Effect.promise(() => dump.arrayBuffer())));
    // SAFETY: see `migratedDataDirKey`; `TestDatabase` reads the value as the string it is.
    project.provide(FreshDatabase.migratedDataDirKey, file as never);
    const context = yield* Effect.context<FileSystem.FileSystem>();
    return () => Effect.runPromiseWith(context)(fs.remove(directory, { recursive: true }));
  }).pipe(Effect.provide(NodeFileSystem.layer), Effect.runPromise);
