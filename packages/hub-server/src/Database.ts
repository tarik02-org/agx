import * as PgClient from "@effect/sql-pg/PgClient";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Migrations from "./Migrations.ts";

/**
 * Applies the loader's pending migrations in one transaction. The core `Migrator` rather than `PgMigrator`: the latter
 * only adds a `pg_dump` schema dump, which needs a child process and node APIs the server does not use.
 */
export const migrateWith = (
  loader: Migrator.Loader,
): Effect.Effect<
  ReadonlyArray<readonly [id: number, name: string]>,
  Migrator.MigrationError | SqlError.SqlError,
  SqlClient.SqlClient
> => Migrator.make({})({ loader });

/** Every pending Effect migration; `AuthLive.migrate` runs it after Better Auth's own migrations. */
export const migrate = migrateWith(Migrations.loader);

/** The PostgreSQL pool from `AGX_HUB_DATABASE_URL`, without migrations. */
export const layerClient: Layer.Layer<PgClient.PgClient | SqlClient.SqlClient, Config.ConfigError | SqlError.SqlError> =
  PgClient.layerConfig({ url: Config.Redacted("AGX_HUB_DATABASE_URL") });

/** Something went wrong in the database; handlers treat it as a defect. */
export type Failure = SqlError.SqlError | Schema.SchemaError;

const isFailure = (error: unknown): error is Failure => SqlError.isSqlError(error) || Schema.isSchemaError(error);

/** Turns database failures into defects, which the API answers with 500 and logs. */
export const orDie = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, Failure>, R> =>
  Effect.catch(effect, (error) =>
    isFailure(error)
      ? Effect.die(error)
      : // SAFETY: every error that is not a `Failure` is one of `Exclude<E, Failure>`.
        Effect.fail(error as Exclude<E, Failure>),
  );
