import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Configuration & rules model v2:
 *
 * - Separates resource `labels` (`resources.labels`, `bundle_items.label`, `rule_targets.label`) from runtime context
 *   `signals` (`clients.signals`, `mcp_contexts.signals`, `rules.conditions->'signals'`).
 * - Adds personal bundle ownership (`bundles.owner_user_id`).
 * - Adds named reusable `contexts` (OR-of-AND match clauses).
 * - Drops `rules_unique_scope` and makes rules named, documented, toggleable, prioritized objects (`name`,
 *   `description`, `enabled`, `priority`, `kind`, `context_id`), backfilling readable names for existing rows.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE resources RENAME COLUMN tags TO labels`;
  yield* sql`ALTER INDEX resources_tags RENAME TO resources_labels`;
  yield* sql`ALTER TABLE clients RENAME COLUMN tags TO signals`;
  yield* sql`ALTER TABLE mcp_contexts RENAME COLUMN tags TO signals`;
  yield* sql`ALTER TABLE bundle_items RENAME COLUMN tag TO label`;
  yield* sql`ALTER TABLE rule_targets RENAME COLUMN tag TO label`;

  yield* sql`
    ALTER TABLE bundles
    ADD COLUMN owner_user_id text REFERENCES users (id) ON DELETE CASCADE
  `;
  yield* sql`CREATE INDEX bundles_owner ON bundles (owner_user_id) WHERE owner_user_id IS NOT NULL`;

  yield* sql`
    CREATE TABLE contexts (
      organization_id text NOT NULL,
      id text NOT NULL,
      owner_user_id text,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      clauses jsonb NOT NULL DEFAULT '[]',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT contexts_pkey PRIMARY KEY (organization_id, id),
      CONSTRAINT contexts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT contexts_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT contexts_id_check CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT contexts_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 200),
      CONSTRAINT contexts_clauses_check CHECK (jsonb_typeof(clauses) = 'array')
    )
  `;
  yield* sql`CREATE INDEX contexts_owner ON contexts (owner_user_id) WHERE owner_user_id IS NOT NULL`;
  yield* sql`
    CREATE TRIGGER contexts_updated_at BEFORE UPDATE ON contexts
    FOR EACH ROW EXECUTE FUNCTION set_updated_at()
  `;
  yield* sql`
    CREATE TRIGGER contexts_config_revision
    AFTER INSERT OR UPDATE OR DELETE ON contexts
    FOR EACH ROW EXECUTE FUNCTION bump_config_revision()
  `;

  yield* sql`DROP INDEX rules_unique_scope`;
  yield* sql`
    ALTER TABLE rules
      ADD COLUMN name text NOT NULL DEFAULT '',
      ADD COLUMN description text NOT NULL DEFAULT '',
      ADD COLUMN enabled boolean NOT NULL DEFAULT true,
      ADD COLUMN priority integer NOT NULL DEFAULT 0,
      ADD COLUMN kind text NOT NULL DEFAULT 'manual',
      ADD COLUMN context_id text
  `;
  yield* sql`
    ALTER TABLE rules
    ADD CONSTRAINT rules_context_fkey FOREIGN KEY (organization_id, context_id)
      REFERENCES contexts (organization_id, id) ON DELETE RESTRICT
  `;
  yield* sql`CREATE INDEX rules_context ON rules (organization_id, context_id) WHERE context_id IS NOT NULL`;

  yield* sql`
    UPDATE rules
    SET conditions = (conditions - 'tags') || jsonb_build_object('signals', conditions->'tags')
    WHERE conditions ? 'tags'
  `;

  yield* sql`
    UPDATE rules
    SET
      kind = CASE WHEN expires_at IS NOT NULL THEN 'grant' ELSE 'manual' END,
      name = left(
        CASE
          WHEN conditions = '{}'::jsonb THEN
            CASE owner
              WHEN 'org' THEN 'Organization global'
              WHEN 'team' THEN 'Team global'
              ELSE 'Global'
            END
          WHEN conditions ? 'path' THEN 'Path ' || (conditions->'path'->>0)
          WHEN conditions ? 'gitRemote' THEN 'Remote ' || (conditions->'gitRemote'->>0)
          WHEN conditions ? 'signals' THEN 'Signals ' || (conditions->'signals'->>0)
          ELSE 'Rule ' || id
        END,
        200
      )
    WHERE btrim(name) = ''
  `;

  yield* sql`
    ALTER TABLE rules
      ADD CONSTRAINT rules_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 200),
      ADD CONSTRAINT rules_priority_check CHECK (priority BETWEEN -1000 AND 1000),
      ADD CONSTRAINT rules_kind_check CHECK (kind IN ('manual', 'quick', 'grant'))
  `;
});
