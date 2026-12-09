/**
 * Each organization's configuration revision (`config_revisions`): a counter the database's triggers bump on every
 * write to its configuration, which `hub_apply` checks a batch's `expected_revision` against.
 */
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";

export class ConfigRevisionStore extends Context.Service<
  ConfigRevisionStore,
  {
    /** The organization's revision; 0 before its first change. */
    readonly current: (organizationId: Session.OrganizationId) => Effect.Effect<number, Database.DatabaseError>;
    /**
     * The organization's revision, its row (made at 0 if missing) locked until the surrounding transaction ends, so
     * no other batch changes the configuration in between.
     */
    readonly lock: (organizationId: Session.OrganizationId) => Effect.Effect<number, Database.DatabaseError>;
  }
>()("@agx-hub/server/ConfigRevisionStore") {}
