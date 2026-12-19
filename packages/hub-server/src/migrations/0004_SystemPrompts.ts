import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * System prompt edits (ADR 0018):
 *
 * - Allows the resource kind `system_prompt`.
 * - Adds `captured_system_prompts`: the default prompts agx launchers captured and pushed, one per harness, version and
 *   model in an organization, which the web app previews edits against.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE resources DROP CONSTRAINT resources_kind_check`;
  yield* sql`
    ALTER TABLE resources
    ADD CONSTRAINT resources_kind_check
      CHECK (kind IN ('mcp_server', 'skill', 'instructions', 'prompt', 'system_prompt'))
  `;

  yield* sql`
    CREATE TABLE captured_system_prompts (
      organization_id text NOT NULL,
      id text NOT NULL,
      harness text NOT NULL,
      version text NOT NULL,
      model text NOT NULL,
      text text NOT NULL,
      digest text NOT NULL,
      captured_at timestamptz NOT NULL DEFAULT now(),
      captured_by_client_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT captured_system_prompts_pkey PRIMARY KEY (organization_id, id),
      CONSTRAINT captured_system_prompts_key UNIQUE (organization_id, harness, version, model),
      CONSTRAINT captured_system_prompts_organization_id_fkey FOREIGN KEY (organization_id)
        REFERENCES organizations (id) ON DELETE CASCADE,
      CONSTRAINT captured_system_prompts_client_fkey FOREIGN KEY (captured_by_client_id) REFERENCES clients (id)
        ON DELETE SET NULL,
      CONSTRAINT captured_system_prompts_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
      CONSTRAINT captured_system_prompts_text_check CHECK (length(text) BETWEEN 1 AND 400000)
    )
  `;
  // The oldest go first when an organization holds too many (`CapturedPromptStore.upsert`).
  yield* sql`CREATE INDEX captured_system_prompts_age ON captured_system_prompts (organization_id, captured_at)`;
  yield* sql`
    CREATE TRIGGER captured_system_prompts_updated_at BEFORE UPDATE ON captured_system_prompts
    FOR EACH ROW EXECUTE FUNCTION set_updated_at()
  `;
});
