import * as Harness from "@agx-hub/domain/Harness";
import * as Session from "@agx-hub/domain/Session";
import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { CapturedPromptStore } from "./CapturedPromptStore.ts";
import type { CapturedKey, NewCaptured } from "./CapturedPromptStore.ts";

const SummaryRow = Schema.Struct({
  id: SystemPrompt.CapturedId,
  harness: Harness.HarnessName,
  version: Schema.String,
  model: Schema.String,
  digest: Schema.String,
  length: Schema.Int,
  captured_at: Schema.DateTimeUtcFromDate,
});
type SummaryRow = typeof SummaryRow.Type;

const CapturedRow = Schema.Struct({ ...SummaryRow.fields, text: Schema.String });

const toSummary = (row: SummaryRow): SystemPrompt.CapturedSummary => ({
  id: row.id,
  harness: row.harness,
  version: row.version,
  model: row.model,
  digest: row.digest,
  length: row.length,
  capturedAt: row.captured_at,
});

const Key = Schema.Struct({ organizationId: Session.OrganizationId, id: SystemPrompt.CapturedId });
const decodeKept = Schema.decodeUnknownEffect(Schema.Tuple([SummaryRow]));
const Id = Schema.Struct({ id: Schema.String });
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Id));

export const makeCapturedPromptStore = Effect.fn("makeCapturedPromptStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findAll = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: SummaryRow,
    execute: (organizationId) => sql`
      SELECT id, harness, version, model, digest, length(text) AS length, captured_at
      FROM captured_system_prompts
      WHERE organization_id = ${organizationId}
      ORDER BY harness, version, model
    `,
  });
  const list = Effect.fn("CapturedPromptStore.list")(function* (organizationId: Session.OrganizationId) {
    return (yield* findAll(organizationId)).map(toSummary);
  }, Database.failsAs("CapturedPromptStore.list"));

  const findOne = SqlSchema.findOneOption({
    Request: Key,
    Result: CapturedRow,
    execute: ({ organizationId, id }) => sql`
      SELECT id, harness, version, model, digest, length(text) AS length, captured_at, text
      FROM captured_system_prompts
      WHERE organization_id = ${organizationId} AND id = ${id}
    `,
  });
  const find = Effect.fn("CapturedPromptStore.find")(function* (key: CapturedKey) {
    return Option.map(yield* findOne(key), (row): SystemPrompt.Captured => ({ ...toSummary(row), text: row.text }));
  }, Database.failsAs("CapturedPromptStore.find"));

  const upsertOne = Effect.fn("CapturedPromptStore.upsertOne")(function* (captured: NewCaptured, keep: number) {
    const [kept] = yield* decodeKept(
      yield* sql`
        INSERT INTO captured_system_prompts
          (organization_id, id, harness, version, model, text, digest, captured_by_client_id)
        VALUES (${captured.organizationId}, ${captured.id}, ${captured.harness}, ${captured.version},
                ${captured.model}, ${captured.text}, ${captured.digest}, ${captured.clientId})
        ON CONFLICT ON CONSTRAINT captured_system_prompts_key DO UPDATE
        SET text = EXCLUDED.text, digest = EXCLUDED.digest, captured_at = now(),
            captured_by_client_id = EXCLUDED.captured_by_client_id, updated_at = now()
        RETURNING id, harness, version, model, digest, length(text) AS length, captured_at
      `,
    );
    yield* sql`
      DELETE FROM captured_system_prompts
      WHERE organization_id = ${captured.organizationId} AND id IN (
        SELECT id FROM captured_system_prompts
        WHERE organization_id = ${captured.organizationId} AND id <> ${kept.id}
        ORDER BY captured_at DESC, id DESC
        OFFSET ${Math.max(0, keep - 1)}
      )
    `;
    return toSummary(kept);
  });
  const upsert = (captured: NewCaptured, keep: number) =>
    sql.withTransaction(upsertOne(captured, keep)).pipe(Database.failsAs("CapturedPromptStore.upsert"));

  const remove = Effect.fn("CapturedPromptStore.delete")(function* ({ organizationId, id }: CapturedKey) {
    const deleted = yield* decodeIds(
      yield* sql`
        DELETE FROM captured_system_prompts
        WHERE organization_id = ${organizationId} AND id = ${id}
        RETURNING id
      `,
    );
    return deleted.length > 0;
  }, Database.failsAs("CapturedPromptStore.delete"));

  return CapturedPromptStore.of({ list, find, upsert, delete: remove });
});

export const CapturedPromptStoreLive = Layer.effect(CapturedPromptStore, makeCapturedPromptStore());
