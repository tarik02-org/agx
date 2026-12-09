import * as PgClient from "@effect/sql-pg/PgClient";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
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

/**
 * A query failed or answered rows that do not decode. Repositories fail with it; nothing in a request can avoid it, so
 * the edges answer it as an internal error.
 */
export class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {
  /** The repository operation, e.g. `ResourceStore.list`. */
  operation: Schema.String,
  cause: Schema.Union([SqlError.SqlError, Schema.instanceOf(Schema.SchemaError)]),
}) {
  override get message(): string {
    return `Database operation ${this.operation} failed`;
  }
}

/** A repository operation's policy: its query and decoding failures become a `DatabaseError` naming `operation`. */
export const failsAs =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, QueryFailure> | DatabaseError, R> =>
    Effect.catch(effect, (error): Effect.Effect<never, Exclude<E, QueryFailure> | DatabaseError> =>
      isQueryFailure(error)
        ? Effect.fail(new DatabaseError({ operation, cause: error }))
        : // SAFETY: every error that is not a `QueryFailure` is one of `Exclude<E, QueryFailure>`.
          Effect.fail(error as Exclude<E, QueryFailure>),
    );

/** What a query fails with: the driver's error, or rows that do not decode. */
type QueryFailure = SqlError.SqlError | Schema.SchemaError;

const isQueryFailure = (error: unknown): error is QueryFailure =>
  SqlError.isSqlError(error) || Schema.isSchemaError(error);

/** Something went wrong in the database; handlers treat it as a defect. */
export type Failure = SqlError.SqlError | Schema.SchemaError;

const isFailure = (error: unknown): error is Failure | DatabaseError =>
  isQueryFailure(error) || Predicate.isTagged(error, "DatabaseError");

/** Turns database failures into defects, which the API answers with 500 and logs. */
export const orDie = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, Exclude<E, Failure | DatabaseError>, R> =>
  Effect.catch(effect, (error) =>
    isFailure(error)
      ? Effect.die(error)
      : // SAFETY: every error that is not a `Failure` is one of `Exclude<E, Failure | DatabaseError>`.
        Effect.fail(error as Exclude<E, Failure | DatabaseError>),
  );
