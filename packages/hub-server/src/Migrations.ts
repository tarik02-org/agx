import * as Migrator from "effect/sql/Migrator";
import Baseline from "./migrations/0001_Baseline.ts";
import BackgroundCalls from "./migrations/0002_BackgroundCalls.ts";
import ConfigModelV2 from "./migrations/0003_ConfigModelV2.ts";
import SystemPrompts from "./migrations/0004_SystemPrompts.ts";

/**
 * Every schema migration, keyed `<id>_<name>`. A static record instead of a directory scan, so the server bundles its
 * migrations and needs no filesystem access to run them. Append new ones from `0002`; never renumber or edit an
 * applied one.
 *
 * They run after Better Auth migrated its own tables (`AuthLive.migrate`), so they may reference them.
 */
export const migrations = {
  "0001_Baseline": Baseline,
  "0002_BackgroundCalls": BackgroundCalls,
  "0003_ConfigModelV2": ConfigModelV2,
  "0004_SystemPrompts": SystemPrompts,
};

export const loader: Migrator.Loader = Migrator.fromRecord(migrations);
