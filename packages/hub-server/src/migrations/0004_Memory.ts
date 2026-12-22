import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Memories agents keep between sessions:
 *
 * - Adds the extension `pg_trgm`, which searching memories forgives typos with.
 * - Allows the resource kind `memory`, the switch rules turn on, at most one per organization.
 * - `memory_batches`: changes made together, with their message and what made them.
 * - `memories`: each person's memories as they are now. A deleted one stays, with `deleted_at`, until the cleanup worker
 *   removes it. `scope` says which of `client_id`, `context_id`, `git_remote` (normalized) and `path` place it. A named context is
 *   not deleted while a memory uses it (`Configuration.removeContext`); deleted memories go with it.
 * - `memory_versions`: every version of a memory, the current one included, as `Memories.State` JSON, with the batch that
 *   made it. A version's batch is therefore there as long as the version is.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`;

  yield* sql`ALTER TABLE resources DROP CONSTRAINT resources_kind_check`;
  yield* sql`
    ALTER TABLE resources
    ADD CONSTRAINT resources_kind_check CHECK (kind IN ('mcp_server', 'skill', 'instructions', 'prompt', 'memory'))
  `;
  yield* sql`CREATE UNIQUE INDEX resources_one_memory ON resources (organization_id) WHERE kind = 'memory'`;

  yield* sql`
    CREATE TABLE memory_batches (
      id text NOT NULL,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      message text NOT NULL,
      client_name text,
      harness text,
      git_remote text,
      created_at timestamptz NOT NULL,
      CONSTRAINT memory_batches_pkey PRIMARY KEY (id),
      CONSTRAINT memory_batches_organization_id_fkey FOREIGN KEY (organization_id)
        REFERENCES organizations (id) ON DELETE CASCADE,
      CONSTRAINT memory_batches_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
  `;
  yield* sql`CREATE INDEX memory_batches_owner ON memory_batches (organization_id, user_id, created_at DESC)`;

  yield* sql`
    CREATE TABLE memories (
      id text NOT NULL,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      scope text NOT NULL,
      client_id text,
      context_id text,
      git_remote text,
      path text,
      name text NOT NULL,
      description text NOT NULL,
      type text NOT NULL,
      body text NOT NULL,
      pinned boolean NOT NULL DEFAULT false,
      version integer NOT NULL,
      last_read_at timestamptz,
      read_count integer NOT NULL DEFAULT 0,
      deleted_at timestamptz,
      changed_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT memories_pkey PRIMARY KEY (id),
      CONSTRAINT memories_organization_id_fkey FOREIGN KEY (organization_id)
        REFERENCES organizations (id) ON DELETE CASCADE,
      CONSTRAINT memories_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT memories_client_id_fkey FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
      CONSTRAINT memories_context_fkey FOREIGN KEY (organization_id, context_id)
        REFERENCES contexts (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT memories_type_check CHECK (type IN ('user', 'feedback', 'project', 'reference')),
      CONSTRAINT memories_place_check CHECK (
        (scope = 'global' AND num_nonnulls(client_id, context_id, git_remote, path) = 0)
        OR (scope = 'machine' AND client_id IS NOT NULL AND num_nonnulls(context_id, git_remote, path) = 0)
        OR (scope = 'context' AND context_id IS NOT NULL AND num_nonnulls(client_id, git_remote, path) = 0)
        OR (scope = 'repo' AND git_remote IS NOT NULL AND num_nonnulls(client_id, context_id, path) = 0)
        OR (scope = 'project' AND client_id IS NOT NULL AND path IS NOT NULL
            AND num_nonnulls(context_id, git_remote) = 0)
      )
    )
  `;
  // Hashed, as a remote and a path may be longer than an index entry can be.
  yield* sql`
    CREATE UNIQUE INDEX memories_name ON memories (
      organization_id, user_id, scope, coalesce(client_id, ''), coalesce(context_id, ''), md5(coalesce(git_remote, '')),
      md5(coalesce(path, '')), name
    ) WHERE deleted_at IS NULL
  `;
  yield* sql`CREATE INDEX memories_client ON memories (client_id) WHERE client_id IS NOT NULL`;
  yield* sql`
    CREATE INDEX memories_context ON memories (organization_id, context_id) WHERE context_id IS NOT NULL
  `;
  yield* sql`CREATE INDEX memories_deleted ON memories (deleted_at) WHERE deleted_at IS NOT NULL`;
  yield* sql`
    CREATE TRIGGER memories_updated_at BEFORE UPDATE ON memories
    FOR EACH ROW EXECUTE FUNCTION set_updated_at()
  `;

  yield* sql`
    CREATE TABLE memory_versions (
      memory_id text NOT NULL,
      version integer NOT NULL,
      batch_id text NOT NULL,
      action text NOT NULL,
      state jsonb NOT NULL,
      created_at timestamptz NOT NULL,
      CONSTRAINT memory_versions_pkey PRIMARY KEY (memory_id, version),
      CONSTRAINT memory_versions_memory_id_fkey FOREIGN KEY (memory_id) REFERENCES memories (id) ON DELETE CASCADE,
      CONSTRAINT memory_versions_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES memory_batches (id) ON DELETE CASCADE,
      CONSTRAINT memory_versions_action_check CHECK (
        action IN ('created', 'updated', 'merged', 'deleted', 'restored')
      )
    )
  `;
  yield* sql`CREATE INDEX memory_versions_batch ON memory_versions (batch_id)`;
});
