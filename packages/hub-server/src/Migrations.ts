import * as Migrator from "effect/sql/Migrator";
import Baseline from "./migrations/0009_Baseline.ts";

/**
 * Every schema migration, keyed `<id>_<name>`. A static record instead of a directory scan, so the server bundles its
 * migrations and needs no filesystem access to run them. Append new ones from `0010`; never renumber or edit an
 * applied one.
 *
 * The migrator runs every migration whose id is above the highest one recorded. `0009_Baseline` is the schema the
 * migrations 1 to 9 built, squashed: a database that ran them has 9 recorded and skips it, an empty one runs it.
 * A database stopped partway through them cannot be brought on from here (`Database.migrate` refuses it).
 *
 * They run after Better Auth migrated its own tables (`Auth.migrate`), so they may reference them.
 */
export const migrations = {
  "0009_Baseline": Baseline,
};

/** The migration the squashed history ends at: what a database migrated before the squash has recorded last. */
export const baseline = 9;

export const loader: Migrator.Loader = Migrator.fromRecord(migrations);
