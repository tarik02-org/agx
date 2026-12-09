import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { ConfigRevisionStore } from "./ConfigRevisionStore.ts";

// Revisions travel as text: drivers answer `bigint` columns as strings or numbers.
const RevisionRow = Schema.Struct({ revision: Schema.FiniteFromString });

export const makeConfigRevisionStore = Effect.fn("makeConfigRevisionStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findCurrent = SqlSchema.findOneOption({
    Request: Session.OrganizationId,
    Result: RevisionRow,
    execute: (organizationId) => sql`
      SELECT revision::text AS revision FROM config_revisions WHERE organization_id = ${organizationId}
    `,
  });
  const current = Effect.fn("ConfigRevisionStore.current")(function* (organizationId: Session.OrganizationId) {
    const found = yield* findCurrent(organizationId);
    return Option.match(found, { onNone: () => 0, onSome: (row) => row.revision });
  }, Database.failsAs("ConfigRevisionStore.current"));

  const findLocked = SqlSchema.findOneOption({
    Request: Session.OrganizationId,
    Result: RevisionRow,
    execute: (organizationId) => sql`
      SELECT revision::text AS revision FROM config_revisions
      WHERE organization_id = ${organizationId} FOR UPDATE
    `,
  });
  const lock = Effect.fn("ConfigRevisionStore.lock")(function* (organizationId: Session.OrganizationId) {
    yield* sql`
      INSERT INTO config_revisions (organization_id, revision) VALUES (${organizationId}, 0)
      ON CONFLICT (organization_id) DO NOTHING
    `;
    const found = yield* findLocked(organizationId);
    return Option.match(found, { onNone: () => 0, onSome: (row) => row.revision });
  }, Database.failsAs("ConfigRevisionStore.lock"));

  return ConfigRevisionStore.of({ current, lock });
});

export const ConfigRevisionStoreLive = Layer.effect(ConfigRevisionStore, makeConfigRevisionStore());
