import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Durable background tool calls and their webhook watches:
 *
 * - `background_calls`: any tool call detached after `AGX_HUB_BACKGROUND_AFTER` or started via `hub_call_start`,
 *   including calls held for approval (`pending_approval`). Arguments/context payloads and tool results are sealed at
 *   rest with `Encryption`. `owner_instance_id` and `lease_expires_at` track which hub process is executing a `running`
 *   call so restarts settle abandoned executions as `failed` without re-running them.
 * - `background_call_watches`: HTTPS webhook callbacks registered via `hub_call_watch` for a background call, with
 *   optional signing secret sealed at rest and bounded retry state.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE background_calls (
      id text NOT NULL,
      organization_id text,
      user_id text NOT NULL,
      client_id text NOT NULL,
      context_id text NOT NULL,
      approval_id text,
      kind text NOT NULL,
      server text NOT NULL,
      resource_id text,
      connection_name text,
      tool text NOT NULL,
      status text NOT NULL,
      sealed_payload bytea,
      sealed_result bytea,
      error_message text,
      owner_instance_id text,
      lease_expires_at timestamptz,
      expires_at timestamptz,
      started_at timestamptz NOT NULL DEFAULT now(),
      settled_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT background_calls_pkey PRIMARY KEY (id),
      CONSTRAINT background_calls_organization_id_fkey FOREIGN KEY (organization_id)
        REFERENCES organizations (id) ON DELETE CASCADE,
      CONSTRAINT background_calls_user_id_fkey FOREIGN KEY (user_id)
        REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT background_calls_client_id_fkey FOREIGN KEY (client_id)
        REFERENCES clients (id) ON DELETE CASCADE,
      CONSTRAINT background_calls_context_id_fkey FOREIGN KEY (context_id)
        REFERENCES mcp_contexts (id) ON DELETE CASCADE,
      CONSTRAINT background_calls_approval_id_fkey FOREIGN KEY (approval_id)
        REFERENCES approvals (id) ON DELETE SET NULL,
      CONSTRAINT background_calls_kind_check CHECK (kind IN ('upstream', 'management', 'access', 'hub')),
      CONSTRAINT background_calls_status_check CHECK (
        status IN ('running', 'pending_approval', 'completed', 'failed', 'denied', 'expired')
      )
    )
  `;
  yield* sql`CREATE INDEX background_calls_context ON background_calls (user_id, context_id, started_at DESC)`;
  yield* sql`CREATE INDEX background_calls_approval ON background_calls (approval_id) WHERE approval_id IS NOT NULL`;
  yield* sql`CREATE INDEX background_calls_running ON background_calls (lease_expires_at) WHERE status = 'running'`;
  yield* sql`
    CREATE INDEX background_calls_pending_expires ON background_calls (expires_at)
    WHERE status = 'pending_approval' AND expires_at IS NOT NULL
  `;
  yield* sql`CREATE INDEX background_calls_settled ON background_calls (settled_at) WHERE settled_at IS NOT NULL`;
  yield* sql`
    CREATE UNIQUE INDEX background_calls_pending_approval_unique ON background_calls (context_id, approval_id)
    WHERE approval_id IS NOT NULL AND status = 'pending_approval'
  `;

  yield* sql`
    CREATE TABLE background_call_watches (
      id text NOT NULL,
      call_id text NOT NULL,
      callback_url text NOT NULL,
      sealed_secret bytea,
      delivery_status text NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      last_status_code integer,
      last_error text,
      next_attempt_at timestamptz,
      delivered_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT background_call_watches_pkey PRIMARY KEY (id),
      CONSTRAINT background_call_watches_call_id_fkey FOREIGN KEY (call_id)
        REFERENCES background_calls (id) ON DELETE CASCADE,
      CONSTRAINT background_call_watches_status_check CHECK (
        delivery_status IN ('pending', 'delivered', 'failed')
      ),
      CONSTRAINT background_call_watches_attempts_check CHECK (attempts >= 0)
    )
  `;
  yield* sql`CREATE INDEX background_call_watches_call ON background_call_watches (call_id, created_at ASC)`;
  yield* sql`
    CREATE INDEX background_call_watches_due ON background_call_watches (next_attempt_at)
    WHERE delivery_status = 'pending' AND next_attempt_at IS NOT NULL
  `;

  for (const table of ["background_calls", "background_call_watches"] as const) {
    yield* sql`
      CREATE TRIGGER ${sql(`${table}_updated_at`)} BEFORE UPDATE ON ${sql(table)}
      FOR EACH ROW EXECUTE FUNCTION set_updated_at()
    `;
  }
});
