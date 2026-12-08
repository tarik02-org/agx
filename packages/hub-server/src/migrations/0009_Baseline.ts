import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The whole schema, as the migrations 1 to 9 left it. A database that ran them has migration 9 recorded and skips this
 * one; an empty database runs it and records 9 (`Migrations.ts`). Better Auth migrates its own tables (`users`,
 * `organizations`, `teams`, `members`, `sessions`, the OAuth tables, …) before this runs (`Auth.migrate`), so these
 * reference them, and this adds what agx hub keeps on them: `updated_at` where Better Auth has none, `teams.deleted_at`.
 * Every constraint is named, so a later migration can drop or replace one by name. Column order follows the history,
 * so a fresh database and a migrated one have the same tables column for column.
 *
 * Blobs
 * - `blobs`: content of the `db` blob store driver, addressed by the lowercase hex SHA-256 of `content`; `NULL`
 *   content when the blob is stored in `blob_chunks`.
 * - `blob_chunks`: a streamed blob in chunks, under the upload's `upload_id` while it arrives (`blob_hash` `NULL`),
 *   then promoted to the hash.
 *
 * Machines and harness credentials
 * - `machines`: the hosts a user runs harnesses on, in the organization every credential bound to one acts in.
 *   `tags` are the labels machine conditions match.
 * - `api_tokens`: long-lived harness credentials. Only the SHA-256 of the secret is kept; `prefix` is its first
 *   characters. A revoked token keeps its row. `manage` lets it change configuration through the management tools;
 *   `tool_loading` and `tags` are what its connections get.
 * - `oauth_grant_settings`: `tool_loading` and `tags` of an MCP OAuth grant, per user, client and machine.
 * - `used_totp_codes`: TOTP codes a sign-in or setup already took, kept while they could still verify.
 *
 * Configuration
 * - `resources`: one table for every kind; `spec` holds the kind's fields as `Resource.ResourceSpec` JSON.
 *   `owner_user_id` is set on a member's personal resource; `draft` is one still being set up, which nobody gets.
 *   `tags` are the tags people gave it; agx hub's own are computed when it is read.
 * - `instruction_versions`: every saved version of an instructions resource, keyed by its `resources.key`, so
 *   deleting a resource and reusing its ID keeps separate histories.
 * - `bundles`, `bundle_items`: a bundle's ordered items, each a resource (with the connection its MCP server is used
 *   with), another bundle or a tag.
 * - `rules`: a rule of an owner (`Org`, `Team`, `User`) with `conditions` (`Rule.Conditions`), an action and a
 *   mode, `tighten` (`Rule.Tightenings`) and an optional expiry. `seq` is the creation order, which orders rules
 *   within a scope. One rule per owner, conditions, action, mode and expiry (`rules_unique_scope`): a second one of
 *   the same adds its targets to the first.
 * - `rule_targets`: a rule's targets, in order (`Configuration` drops rules left without one).
 * - `config_revisions`: one counter per organization, bumped by triggers on every write to the tables above, which
 *   `hub_apply` compares with the revision the caller last read.
 * - `mcp_contexts`: the context each MCP connection set with `set_context` (`McpContexts`), with its harness, tags,
 *   the session's grants, and the name and version its client gave in `initialize`: the endpoint is stateless, so
 *   any replica must find it.
 *
 * IDs are slugs, unique per organization among the rows not deleted, and stable.
 *
 * Upstream servers
 * - `upstream_credentials`: what agx hub reaches an upstream server or a Git repository with. `owner` `User` is a
 *   personal connection to one server (`resource_id`, under `connection_name`, made with `auth_method`, listed by
 *   `position`) or, with neither, a personal Git credential; `Org` and `Team` are shared. `sealed` holds the secret
 *   (`Upstream.Secret` JSON), encrypted with `credential:<id>` as associated data.
 * - `upstream_oauth_flows`: an OAuth sign-in started, keyed by its `state`, until the provider redirects back or it
 *   expires; sealed with `oauth-flow:<state>`.
 * - `upstream_server_secrets`: a static OAuth client secret of one OAuth method of a server, sealed with
 *   `server-secret:<organization>:<resource>`.
 * - `upstream_oauth_clients`: a client agx hub registered dynamically for one user's personal connection to a server,
 *   sealed with `oauth-client:<organization>:<user>:<resource>`. `granted_at` is when a sign-in with it last got
 *   tokens: only a granted registration is reused.
 * - `secret_requests`: one-time links to the page where a user pastes a token or headers for a connection.
 * - `tool_approvals`: calls of `ask` tools (`call`) and access requests (`access`) waiting for, or past, the user's
 *   decision. `arguments_hash` is the SHA-256 of the canonical server, tool and arguments a retry must match;
 *   `sealed_arguments` their redacted preview, sealed with `approval:<id>`. At most one pending approval per call and
 *   per access request of a resource's row (`tool_approvals_pending_*`), so replicas taking the same one at once
 *   share it.
 * - `tool_calls`: the audit log; no arguments. It outlives the machines and resources it names. `resource_id` is
 *   `NULL` for agx hub's own management tools; `harness`, `harness_name`, `client_version` and `session` say which
 *   agent made the call, where known.
 *
 * Skills
 * - `skill_sources`: a Git repository, a directory in it and an update policy (`git`), or a source kept and edited in
 *   agx hub (`local`). `locked_commit` is the commit whose versions are served; `latest_commit` what the ref resolved
 *   to at the last check. `owner_user_id` is set on a member's personal source.
 * - `skill_imports`: one row per commit a source was imported at (a local source's save, with its author and
 *   message), with the problems the import met. `seq` orders imports made within the same instant.
 * - `skill_versions`: the skills one import found; files and the tree manifest are in the blob store. `origin_*` is
 *   the version a fork was copied from, without a foreign key: the fork keeps its history.
 *
 * - `bus_events`: the event bus's log (`EventBus`), so a replica whose listener reconnects replays what it missed.
 *
 * Soft deletion
 * - `deleted_at` on `resources`, `bundles`, `rules`, `skill_sources`, `teams`, `machines` and `upstream_credentials`:
 *   deleting one of them sets it; the cleanup worker removes the row for good after the retention. A deleted
 *   credential keeps no secret past its own shorter retention: `sealed` and `oauth_state` are then `NULL`.
 * - `resources`, `bundles` and `skill_sources` are keyed by a surrogate `key`; `(organization_id, id)` is unique among
 *   the rows not deleted only, so a deleted ID can be taken again. What references one of them records the row it
 *   means as `<parent>_key` next to the ID (`bundle_items.resource_key`, `skill_imports.source_key`, …), so a row
 *   created again under a deleted one's ID does not take over its targets, items, credentials or imports. A trigger
 *   (`fill_parent_key`) fills the key on insert from the row not deleted with that ID, refusing an ID without one as a
 *   foreign key would; the foreign key on `(key, organization_id, id)` keeps the two consistent.
 * - Unique constraints that names rely on (`machines_user_name`, `upstream_credentials_personal`,
 *   `rules_unique_scope`) hold among rows not deleted only.
 * - No foreign key cascades or sets `NULL`: every one is a plain reference. Rows are removed for good only by the
 *   cleanup worker, which removes what references them first. (An instruction's versions go with its resource row.)
 *
 * `updated_at`, on every table whose rows are updated, is kept by the `set_updated_at` trigger (`<table>_updated_at`)
 * rather than by each statement, so Better Auth's writes, which do not go through agx hub's code, keep it too.
 */

/** Better Auth's tables that get an `updated_at` of agx hub's, which Better Auth's schema does not have. */
const authTablesGainingUpdatedAt = [
  "organizations",
  "members",
  "invitations",
  "passkeys",
  "two_factors",
  "oauth_access_tokens",
  "oauth_refresh_tokens",
] as const;

/** The tables whose writes bump the organization's configuration revision. */
const configurationTables = ["resources", "bundles", "bundle_items", "rules", "rule_targets"] as const;

/** Columns naming a parent's row by key next to its ID: table, ID column, key column, parent. */
const keyedReferences = [
  ["bundle_items", "bundle_id", "bundle_key", "bundles"],
  ["bundle_items", "resource_id", "resource_key", "resources"],
  ["bundle_items", "child_bundle_id", "child_bundle_key", "bundles"],
  ["rule_targets", "resource_id", "resource_key", "resources"],
  ["rule_targets", "bundle_id", "bundle_key", "bundles"],
  ["upstream_credentials", "resource_id", "resource_key", "resources"],
  ["upstream_server_secrets", "resource_id", "resource_key", "resources"],
  ["upstream_oauth_clients", "resource_id", "resource_key", "resources"],
  ["secret_requests", "resource_id", "resource_key", "resources"],
  ["tool_approvals", "resource_id", "resource_key", "resources"],
  ["skill_imports", "source_id", "source_key", "skill_sources"],
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  for (const table of authTablesGainingUpdatedAt) {
    yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now()`;
  }
  yield* sql`ALTER TABLE teams ADD COLUMN deleted_at timestamptz`;
  yield* sql`CREATE INDEX teams_deleted ON teams (deleted_at) WHERE deleted_at IS NOT NULL`;

  yield* sql`
    CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.updated_at := now();
      RETURN NEW;
    END $$
  `;
  yield* sql`
    CREATE FUNCTION fill_parent_key() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      parent text := TG_ARGV[0];
      id_column text := TG_ARGV[1];
      key_column text := TG_ARGV[2];
      fields jsonb := to_jsonb(NEW);
      parent_key bigint;
    BEGIN
      IF fields ->> id_column IS NULL OR fields ->> key_column IS NOT NULL THEN
        RETURN NEW;
      END IF;
      EXECUTE format('SELECT key FROM %I WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL', parent)
        INTO parent_key USING fields ->> 'organization_id', fields ->> id_column;
      IF parent_key IS NULL THEN
        RAISE foreign_key_violation USING
          MESSAGE = format('%s.%s %s is not in %s', TG_TABLE_NAME, id_column, fields ->> id_column, parent),
          TABLE = TG_TABLE_NAME, COLUMN = id_column;
      END IF;
      RETURN jsonb_populate_record(NEW, jsonb_build_object(key_column, parent_key));
    END $$
  `;

  yield* sql`
    CREATE TABLE blobs (
      hash text NOT NULL,
      content bytea,
      size bigint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT blobs_pkey PRIMARY KEY (hash),
      CONSTRAINT blobs_hash_check CHECK (hash ~ '^[0-9a-f]{64}$'),
      CONSTRAINT blobs_size_check CHECK (size >= 0)
    )
  `;
  yield* sql`
    CREATE TABLE blob_chunks (
      upload_id text NOT NULL,
      seq integer NOT NULL,
      blob_hash text,
      content bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT blob_chunks_pkey PRIMARY KEY (upload_id, seq),
      CONSTRAINT blob_chunks_blob_hash_fkey FOREIGN KEY (blob_hash) REFERENCES blobs (hash),
      CONSTRAINT blob_chunks_seq_check CHECK (seq >= 0)
    )
  `;
  yield* sql`CREATE INDEX blob_chunks_blob ON blob_chunks (blob_hash, seq) WHERE blob_hash IS NOT NULL`;
  yield* sql`CREATE INDEX blob_chunks_staging ON blob_chunks (created_at) WHERE blob_hash IS NULL`;

  yield* sql`
    CREATE TABLE machines (
      id text NOT NULL,
      user_id text NOT NULL,
      name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      organization_id text NOT NULL,
      tags jsonb NOT NULL DEFAULT '[]',
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      CONSTRAINT machines_pkey PRIMARY KEY (id),
      CONSTRAINT machines_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT machines_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT machines_name_check CHECK (length(name) BETWEEN 1 AND 100),
      CONSTRAINT machines_tags_check CHECK (jsonb_typeof(tags) = 'array')
    )
  `;
  yield* sql`CREATE UNIQUE INDEX machines_user_name ON machines (user_id, lower(name)) WHERE deleted_at IS NULL`;
  yield* sql`CREATE INDEX machines_organization ON machines (organization_id)`;
  yield* sql`CREATE INDEX machines_deleted ON machines (deleted_at) WHERE deleted_at IS NOT NULL`;

  yield* sql`
    CREATE TABLE api_tokens (
      id text NOT NULL,
      user_id text NOT NULL,
      machine_id text NOT NULL,
      name text NOT NULL,
      prefix text NOT NULL,
      secret_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz,
      revoked_at timestamptz,
      manage boolean NOT NULL DEFAULT false,
      tool_loading text NOT NULL DEFAULT 'native',
      tags jsonb NOT NULL DEFAULT '[]',
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT api_tokens_pkey PRIMARY KEY (id),
      CONSTRAINT api_tokens_secret_hash_key UNIQUE (secret_hash),
      CONSTRAINT api_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT api_tokens_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES machines (id),
      CONSTRAINT api_tokens_name_check CHECK (length(name) BETWEEN 1 AND 100),
      CONSTRAINT api_tokens_secret_hash_check CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
      CONSTRAINT api_tokens_tool_loading_check CHECK (tool_loading IN ('native', 'search')),
      CONSTRAINT api_tokens_tags_check CHECK (jsonb_typeof(tags) = 'array')
    )
  `;
  yield* sql`CREATE INDEX api_tokens_user ON api_tokens (user_id) WHERE revoked_at IS NULL`;
  yield* sql`CREATE INDEX api_tokens_machine ON api_tokens (machine_id)`;

  yield* sql`
    CREATE TABLE oauth_grant_settings (
      user_id text NOT NULL,
      client_id text NOT NULL,
      machine_id text NOT NULL,
      tool_loading text NOT NULL DEFAULT 'native',
      tags jsonb NOT NULL DEFAULT '[]',
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT oauth_grant_settings_pkey PRIMARY KEY (user_id, client_id, machine_id),
      CONSTRAINT oauth_grant_settings_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT oauth_grant_settings_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES machines (id),
      CONSTRAINT oauth_grant_settings_tool_loading_check CHECK (tool_loading IN ('native', 'search')),
      CONSTRAINT oauth_grant_settings_tags_check CHECK (jsonb_typeof(tags) = 'array')
    )
  `;
  yield* sql`CREATE INDEX oauth_grant_settings_machine ON oauth_grant_settings (machine_id)`;

  yield* sql`
    CREATE TABLE used_totp_codes (
      user_id text NOT NULL,
      code text NOT NULL,
      expires_at timestamptz NOT NULL,
      CONSTRAINT used_totp_codes_pkey PRIMARY KEY (user_id, code),
      CONSTRAINT used_totp_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id)
    )
  `;

  yield* sql`
    CREATE TABLE resources (
      organization_id text NOT NULL,
      id text NOT NULL,
      kind text NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      spec jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      owner_user_id text,
      draft boolean NOT NULL DEFAULT false,
      tags jsonb NOT NULL DEFAULT '[]',
      deleted_at timestamptz,
      key bigint GENERATED ALWAYS AS IDENTITY,
      CONSTRAINT resources_pkey PRIMARY KEY (key),
      CONSTRAINT resources_key_organization_id_id_key UNIQUE (key, organization_id, id),
      CONSTRAINT resources_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT resources_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES users (id),
      CONSTRAINT resources_id_check CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT resources_kind_check CHECK (kind IN ('McpServer', 'Skill', 'Instructions', 'Prompt')),
      CONSTRAINT resources_name_check CHECK (length(name) BETWEEN 1 AND 200),
      CONSTRAINT resources_draft_personal CHECK (NOT draft OR owner_user_id IS NOT NULL),
      CONSTRAINT resources_tags_check CHECK (jsonb_typeof(tags) = 'array')
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX resources_organization_id_id ON resources (organization_id, id) WHERE deleted_at IS NULL
  `;
  yield* sql`CREATE INDEX resources_owner ON resources (owner_user_id) WHERE owner_user_id IS NOT NULL`;
  yield* sql`CREATE INDEX resources_tags ON resources USING gin (tags)`;
  yield* sql`CREATE INDEX resources_deleted ON resources (deleted_at) WHERE deleted_at IS NOT NULL`;

  yield* sql`
    CREATE TABLE instruction_versions (
      resource_key bigint NOT NULL,
      version integer NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      content text NOT NULL,
      sort_order integer NOT NULL,
      author_id text,
      author_name text,
      message text,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT instruction_versions_pkey PRIMARY KEY (resource_key, version),
      CONSTRAINT instruction_versions_resource_key_fkey FOREIGN KEY (resource_key) REFERENCES resources (key)
        ON DELETE CASCADE,
      CONSTRAINT instruction_versions_version_positive CHECK (version >= 1)
    )
  `;
  yield* sql`CREATE INDEX instruction_versions_resource_key_idx ON instruction_versions (resource_key, version DESC)`;

  yield* sql`
    CREATE TABLE bundles (
      organization_id text NOT NULL,
      id text NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      key bigint GENERATED ALWAYS AS IDENTITY,
      CONSTRAINT bundles_pkey PRIMARY KEY (key),
      CONSTRAINT bundles_key_organization_id_id_key UNIQUE (key, organization_id, id),
      CONSTRAINT bundles_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT bundles_id_check CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT bundles_name_check CHECK (length(name) BETWEEN 1 AND 200)
    )
  `;
  yield* sql`CREATE UNIQUE INDEX bundles_organization_id_id ON bundles (organization_id, id) WHERE deleted_at IS NULL`;
  yield* sql`CREATE INDEX bundles_deleted ON bundles (deleted_at) WHERE deleted_at IS NOT NULL`;
  yield* sql`
    CREATE TABLE bundle_items (
      organization_id text NOT NULL,
      bundle_id text NOT NULL,
      position integer NOT NULL,
      resource_id text,
      child_bundle_id text,
      tag text,
      connection_name text,
      bundle_key bigint NOT NULL,
      resource_key bigint,
      child_bundle_key bigint,
      CONSTRAINT bundle_items_pkey PRIMARY KEY (bundle_key, position),
      CONSTRAINT bundle_items_bundle_key_fkey FOREIGN KEY (bundle_key, organization_id, bundle_id)
        REFERENCES bundles (key, organization_id, id),
      CONSTRAINT bundle_items_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id)
        REFERENCES resources (key, organization_id, id),
      CONSTRAINT bundle_items_child_bundle_key_fkey FOREIGN KEY (child_bundle_key, organization_id, child_bundle_id)
        REFERENCES bundles (key, organization_id, id),
      CONSTRAINT bundle_items_position_check CHECK (position >= 0),
      CONSTRAINT bundle_items_one_target CHECK (num_nonnulls(resource_id, child_bundle_id, tag) = 1),
      CONSTRAINT bundle_items_connection_name CHECK (
        connection_name IS NULL OR (resource_id IS NOT NULL AND connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$')
      ),
      CONSTRAINT bundle_items_resource_key_check CHECK ((resource_id IS NULL) = (resource_key IS NULL)),
      CONSTRAINT bundle_items_child_bundle_key_check CHECK ((child_bundle_id IS NULL) = (child_bundle_key IS NULL))
    )
  `;

  yield* sql`
    CREATE TABLE rules (
      id text NOT NULL,
      seq bigint GENERATED ALWAYS AS IDENTITY,
      organization_id text NOT NULL,
      owner text NOT NULL,
      team_id text,
      user_id text,
      action text NOT NULL,
      mode text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      conditions jsonb NOT NULL DEFAULT '{}',
      tighten jsonb NOT NULL DEFAULT '{}',
      expires_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      CONSTRAINT rules_pkey PRIMARY KEY (id),
      CONSTRAINT rules_seq_key UNIQUE (seq),
      CONSTRAINT rules_organization_id_id_key UNIQUE (organization_id, id),
      CONSTRAINT rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT rules_team_id_fkey FOREIGN KEY (team_id) REFERENCES teams (id),
      CONSTRAINT rules_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT rules_owner CHECK (
        (owner = 'Org' AND team_id IS NULL AND user_id IS NULL)
        OR (owner = 'Team' AND team_id IS NOT NULL AND user_id IS NULL)
        OR (owner = 'User' AND team_id IS NULL AND user_id IS NOT NULL)
      ),
      CONSTRAINT rules_conditions CHECK (jsonb_typeof(conditions) = 'object'),
      CONSTRAINT rules_action_check CHECK (action IN ('add', 'request', 'remove')),
      CONSTRAINT rules_mode_check CHECK (mode IN ('enforce', 'default', 'optional')),
      CONSTRAINT rules_mode CHECK (mode = 'default' OR (action = 'add' AND owner IN ('Org', 'Team'))),
      CONSTRAINT rules_tighten CHECK (jsonb_typeof(tighten) = 'object' AND (action <> 'remove' OR tighten = '{}'))
    )
  `;
  // The conditions by their hash: equal conditions are equal JSON (`Rule.conditionsOf` sorts every list), and a
  // long list of paths would not fit a B-tree entry.
  yield* sql`
    CREATE UNIQUE INDEX rules_unique_scope
    ON rules (organization_id, owner, team_id, user_id, (md5(conditions::text)), action, mode, expires_at)
    NULLS NOT DISTINCT
    WHERE deleted_at IS NULL
  `;
  yield* sql`CREATE INDEX rules_organization ON rules (organization_id, owner) WHERE user_id IS NULL`;
  yield* sql`CREATE INDEX rules_user ON rules (user_id) WHERE user_id IS NOT NULL`;
  yield* sql`CREATE INDEX rules_team ON rules (team_id) WHERE team_id IS NOT NULL`;
  yield* sql`CREATE INDEX rules_expires ON rules (expires_at) WHERE expires_at IS NOT NULL`;
  yield* sql`CREATE INDEX rules_deleted ON rules (deleted_at) WHERE deleted_at IS NOT NULL`;
  yield* sql`
    CREATE TABLE rule_targets (
      organization_id text NOT NULL,
      rule_id text NOT NULL,
      position integer NOT NULL,
      resource_id text,
      bundle_id text,
      tag text,
      connection_name text,
      resource_key bigint,
      bundle_key bigint,
      CONSTRAINT rule_targets_pkey PRIMARY KEY (rule_id, position),
      CONSTRAINT rule_targets_organization_id_rule_id_fkey FOREIGN KEY (organization_id, rule_id)
        REFERENCES rules (organization_id, id),
      CONSTRAINT rule_targets_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id)
        REFERENCES resources (key, organization_id, id),
      CONSTRAINT rule_targets_bundle_key_fkey FOREIGN KEY (bundle_key, organization_id, bundle_id)
        REFERENCES bundles (key, organization_id, id),
      CONSTRAINT rule_targets_position_check CHECK (position >= 0),
      CONSTRAINT rule_targets_one_target CHECK (num_nonnulls(resource_id, bundle_id, tag) = 1),
      CONSTRAINT rule_targets_connection_name CHECK (
        connection_name IS NULL OR (resource_id IS NOT NULL AND connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$')
      ),
      CONSTRAINT rule_targets_resource_key_check CHECK ((resource_id IS NULL) = (resource_key IS NULL)),
      CONSTRAINT rule_targets_bundle_key_check CHECK ((bundle_id IS NULL) = (bundle_key IS NULL))
    )
  `;

  yield* sql`
    CREATE TABLE config_revisions (
      organization_id text NOT NULL,
      revision bigint NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT config_revisions_pkey PRIMARY KEY (organization_id),
      CONSTRAINT config_revisions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
    )
  `;
  yield* sql`
    CREATE FUNCTION bump_config_revision() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE org text;
    BEGIN
      IF TG_OP = 'DELETE' THEN org := OLD.organization_id; ELSE org := NEW.organization_id; END IF;
      INSERT INTO config_revisions (organization_id, revision)
      SELECT org, 1 WHERE EXISTS (SELECT 1 FROM organizations WHERE id = org)
      ON CONFLICT (organization_id) DO UPDATE SET revision = config_revisions.revision + 1;
      RETURN NULL;
    END $$
  `;
  for (const table of configurationTables) {
    yield* sql`
      CREATE TRIGGER ${sql(`${table}_config_revision`)}
      AFTER INSERT OR UPDATE OR DELETE ON ${sql(table)}
      FOR EACH ROW EXECUTE FUNCTION bump_config_revision()
    `;
  }

  yield* sql`
    CREATE TABLE mcp_contexts (
      key text NOT NULL,
      user_id text NOT NULL,
      context jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      harness text,
      tags jsonb NOT NULL DEFAULT '[]',
      grants jsonb NOT NULL DEFAULT '{"resources": [], "tools": []}',
      client_name text,
      client_version text,
      CONSTRAINT mcp_contexts_pkey PRIMARY KEY (key),
      CONSTRAINT mcp_contexts_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT mcp_contexts_tags_check CHECK (jsonb_typeof(tags) = 'array')
    )
  `;

  yield* sql`
    CREATE TABLE upstream_credentials (
      id text NOT NULL,
      organization_id text NOT NULL,
      owner text NOT NULL,
      user_id text,
      team_id text,
      resource_id text,
      name text NOT NULL,
      kind text NOT NULL,
      sealed bytea,
      header_names jsonb NOT NULL DEFAULT '[]',
      oauth_state jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      auth_method text,
      connection_name text,
      deleted_at timestamptz,
      resource_key bigint,
      position integer,
      CONSTRAINT upstream_credentials_pkey PRIMARY KEY (id),
      CONSTRAINT upstream_credentials_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT upstream_credentials_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT upstream_credentials_team_id_fkey FOREIGN KEY (team_id) REFERENCES teams (id),
      CONSTRAINT upstream_credentials_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id)
        REFERENCES resources (key, organization_id, id),
      CONSTRAINT upstream_credentials_owner_check CHECK (owner IN ('User', 'Org', 'Team')),
      CONSTRAINT upstream_credentials_owner CHECK (
        (owner = 'User' AND user_id IS NOT NULL AND team_id IS NULL
          AND (resource_id IS NOT NULL OR kind IN ('bearer', 'headers')))
        OR (owner = 'Org' AND user_id IS NULL AND team_id IS NULL AND resource_id IS NULL)
        OR (owner = 'Team' AND user_id IS NULL AND team_id IS NOT NULL AND resource_id IS NULL)
      ),
      CONSTRAINT upstream_credentials_connection_name CHECK (
        (owner = 'User' AND resource_id IS NOT NULL) = (connection_name IS NOT NULL)
        AND (connection_name IS NULL OR connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$')
      ),
      CONSTRAINT upstream_credentials_auth_method CHECK (
        owner <> 'User' OR resource_id IS NULL OR auth_method IS NOT NULL
      ),
      CONSTRAINT upstream_credentials_name_check CHECK (length(name) BETWEEN 1 AND 200),
      CONSTRAINT upstream_credentials_kind_check CHECK (kind IN ('none', 'bearer', 'headers', 'oauth')),
      CONSTRAINT upstream_credentials_resource_key_check CHECK ((resource_id IS NULL) = (resource_key IS NULL)),
      CONSTRAINT upstream_credentials_sealed CHECK (sealed IS NOT NULL OR deleted_at IS NOT NULL),
      CONSTRAINT upstream_credentials_oauth_state CHECK (sealed IS NULL OR (kind = 'oauth') = (oauth_state IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX upstream_credentials_personal
    ON upstream_credentials (user_id, organization_id, resource_id, connection_name)
    WHERE owner = 'User' AND deleted_at IS NULL
  `;
  yield* sql`CREATE INDEX upstream_credentials_organization ON upstream_credentials (organization_id)`;
  yield* sql`CREATE INDEX upstream_credentials_deleted ON upstream_credentials (deleted_at) WHERE deleted_at IS NOT NULL`;
  yield* sql`
    CREATE TABLE upstream_oauth_flows (
      state text NOT NULL,
      credential_id text NOT NULL,
      user_id text NOT NULL,
      sealed bytea NOT NULL,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT upstream_oauth_flows_pkey PRIMARY KEY (state),
      CONSTRAINT upstream_oauth_flows_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES upstream_credentials (id),
      CONSTRAINT upstream_oauth_flows_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id)
    )
  `;
  yield* sql`CREATE INDEX upstream_oauth_flows_expires ON upstream_oauth_flows (expires_at)`;
  yield* sql`CREATE INDEX upstream_oauth_flows_credential ON upstream_oauth_flows (credential_id)`;
  yield* sql`
    CREATE TABLE upstream_server_secrets (
      organization_id text NOT NULL,
      resource_id text NOT NULL,
      sealed bytea NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      method_key text NOT NULL,
      resource_key bigint NOT NULL,
      CONSTRAINT upstream_server_secrets_pkey PRIMARY KEY (resource_key, method_key),
      CONSTRAINT upstream_server_secrets_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id)
        REFERENCES resources (key, organization_id, id)
    )
  `;
  yield* sql`
    CREATE TABLE upstream_oauth_clients (
      organization_id text NOT NULL,
      user_id text NOT NULL,
      resource_id text NOT NULL,
      issuer text NOT NULL,
      redirect_uri text NOT NULL,
      sealed bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      resource_key bigint NOT NULL,
      granted_at timestamptz,
      CONSTRAINT upstream_oauth_clients_pkey PRIMARY KEY (user_id, resource_key),
      CONSTRAINT upstream_oauth_clients_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT upstream_oauth_clients_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id)
        REFERENCES resources (key, organization_id, id)
    )
  `;
  yield* sql`
    CREATE TABLE secret_requests (
      id text NOT NULL,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      resource_id text NOT NULL,
      kind text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      connection_name text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      resource_key bigint NOT NULL,
      CONSTRAINT secret_requests_pkey PRIMARY KEY (id),
      CONSTRAINT secret_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT secret_requests_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id)
        REFERENCES resources (key, organization_id, id),
      CONSTRAINT secret_requests_kind_check CHECK (kind IN ('bearer', 'headers'))
    )
  `;
  yield* sql`CREATE INDEX secret_requests_expires ON secret_requests (expires_at)`;

  yield* sql`
    CREATE TABLE tool_approvals (
      id text NOT NULL,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      machine_id text NOT NULL,
      resource_id text,
      tool text NOT NULL,
      status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      decided_at timestamptz,
      expires_at timestamptz NOT NULL,
      arguments_hash text NOT NULL,
      sealed_arguments bytea,
      kind text NOT NULL DEFAULT 'call',
      connection_name text,
      reason text,
      place jsonb,
      context_key text,
      granted text,
      updated_at timestamptz NOT NULL DEFAULT now(),
      resource_key bigint,
      CONSTRAINT tool_approvals_pkey PRIMARY KEY (id),
      CONSTRAINT tool_approvals_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT tool_approvals_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT tool_approvals_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES machines (id),
      CONSTRAINT tool_approvals_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id)
        REFERENCES resources (key, organization_id, id),
      CONSTRAINT tool_approvals_kind_check CHECK (kind IN ('call', 'access')),
      CONSTRAINT tool_approvals_status_check CHECK (status IN ('pending', 'approved', 'denied', 'used')),
      CONSTRAINT tool_approvals_granted_check CHECK (granted IN ('once', 'session', 'hours', 'always')),
      CONSTRAINT tool_approvals_access CHECK (
        kind = 'call' OR (resource_id IS NOT NULL AND connection_name IS NOT NULL AND place IS NOT NULL)
      ),
      CONSTRAINT tool_approvals_resource_key_check CHECK ((resource_id IS NULL) = (resource_key IS NULL))
    )
  `;
  yield* sql`CREATE INDEX tool_approvals_user ON tool_approvals (user_id, created_at DESC)`;
  yield* sql`CREATE INDEX tool_approvals_machine ON tool_approvals (machine_id)`;
  yield* sql`CREATE INDEX tool_approvals_expires ON tool_approvals (expires_at)`;
  // One pending approval per call and access request of a resource's row: one created again under its ID starts anew.
  yield* sql`
    CREATE UNIQUE INDEX tool_approvals_pending_call ON tool_approvals
      (organization_id, user_id, machine_id, (coalesce(resource_key, 0)), tool, arguments_hash)
    WHERE kind = 'call' AND status = 'pending'
  `;
  yield* sql`
    CREATE UNIQUE INDEX tool_approvals_pending_access ON tool_approvals
      (organization_id, user_id, (coalesce(context_key, '')), resource_key, connection_name)
    WHERE kind = 'access' AND status = 'pending'
  `;
  yield* sql`
    CREATE TABLE tool_calls (
      id bigint GENERATED ALWAYS AS IDENTITY,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      machine_id text,
      resource_id text,
      tool text NOT NULL,
      outcome text NOT NULL,
      duration_ms integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      harness text,
      harness_name text,
      client_version text,
      session text,
      CONSTRAINT tool_calls_pkey PRIMARY KEY (id),
      CONSTRAINT tool_calls_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT tool_calls_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id),
      CONSTRAINT tool_calls_outcome_check CHECK (
        outcome IN ('ok', 'error', 'failed', 'cancelled', 'timed_out', 'blocked', 'approval_required', 'denied')
      ),
      CONSTRAINT tool_calls_duration_ms_check CHECK (duration_ms >= 0)
    )
  `;
  yield* sql`CREATE INDEX tool_calls_organization ON tool_calls (organization_id, created_at DESC)`;
  yield* sql`CREATE INDEX tool_calls_user ON tool_calls (user_id, created_at DESC)`;
  yield* sql`CREATE INDEX tool_calls_created ON tool_calls (created_at)`;

  yield* sql`
    CREATE TABLE skill_sources (
      organization_id text NOT NULL,
      id text NOT NULL,
      name text NOT NULL,
      repository_url text,
      subpath text NOT NULL DEFAULT '',
      policy text,
      ref text,
      credential_id text,
      locked_commit text,
      latest_commit text,
      last_checked_at timestamptz,
      last_check_error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      kind text NOT NULL DEFAULT 'git',
      owner_user_id text,
      deleted_at timestamptz,
      key bigint GENERATED ALWAYS AS IDENTITY,
      CONSTRAINT skill_sources_pkey PRIMARY KEY (key),
      CONSTRAINT skill_sources_key_organization_id_id_key UNIQUE (key, organization_id, id),
      CONSTRAINT skill_sources_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id),
      CONSTRAINT skill_sources_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES users (id),
      CONSTRAINT skill_sources_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES upstream_credentials (id),
      CONSTRAINT skill_sources_id_check CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT skill_sources_kind_check CHECK (kind IN ('git', 'local')),
      CONSTRAINT skill_sources_name_check CHECK (length(name) BETWEEN 1 AND 200),
      CONSTRAINT skill_sources_policy_check CHECK (policy IN ('pinned', 'branch', 'semver')),
      CONSTRAINT skill_sources_git_spec CHECK (
        (kind = 'git') = (repository_url IS NOT NULL AND policy IS NOT NULL AND ref IS NOT NULL)
      )
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX skill_sources_organization_id_id ON skill_sources (organization_id, id) WHERE deleted_at IS NULL
  `;
  yield* sql`CREATE INDEX skill_sources_tracking ON skill_sources (last_checked_at) WHERE policy <> 'pinned'`;
  yield* sql`CREATE INDEX skill_sources_credential ON skill_sources (credential_id) WHERE credential_id IS NOT NULL`;
  yield* sql`CREATE INDEX skill_sources_deleted ON skill_sources (deleted_at) WHERE deleted_at IS NOT NULL`;
  yield* sql`
    CREATE TABLE skill_imports (
      organization_id text NOT NULL,
      source_id text NOT NULL,
      commit_sha text NOT NULL,
      resolved_ref text NOT NULL,
      problems jsonb NOT NULL DEFAULT '[]',
      imported_at timestamptz NOT NULL DEFAULT now(),
      seq bigint GENERATED ALWAYS AS IDENTITY,
      author_id text,
      author_name text,
      message text,
      source_key bigint NOT NULL,
      CONSTRAINT skill_imports_pkey PRIMARY KEY (source_key, commit_sha),
      CONSTRAINT skill_imports_source_key_fkey FOREIGN KEY (source_key, organization_id, source_id)
        REFERENCES skill_sources (key, organization_id, id)
    )
  `;
  yield* sql`
    CREATE TABLE skill_versions (
      organization_id text NOT NULL,
      source_id text NOT NULL,
      commit_sha text NOT NULL,
      skill_name text NOT NULL,
      path text NOT NULL,
      manifest_hash text NOT NULL,
      description text NOT NULL,
      frontmatter jsonb NOT NULL,
      file_count integer NOT NULL,
      total_size bigint NOT NULL,
      origin_source_id text,
      origin_skill_name text,
      origin_commit text,
      source_key bigint NOT NULL,
      CONSTRAINT skill_versions_pkey PRIMARY KEY (source_key, commit_sha, skill_name),
      CONSTRAINT skill_versions_source_key_commit_sha_fkey FOREIGN KEY (source_key, commit_sha)
        REFERENCES skill_imports (source_key, commit_sha),
      CONSTRAINT skill_versions_origin CHECK (
        (origin_source_id IS NULL) = (origin_skill_name IS NULL) AND (origin_source_id IS NULL) = (origin_commit IS NULL)
      )
    )
  `;
  yield* sql`
    CREATE TRIGGER skill_versions_source_key BEFORE INSERT ON skill_versions
    FOR EACH ROW EXECUTE FUNCTION fill_parent_key('skill_sources', 'source_id', 'source_key')
  `;

  yield* sql`
    CREATE TABLE bus_events (
      id bigint GENERATED ALWAYS AS IDENTITY,
      payload text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT bus_events_pkey PRIMARY KEY (id)
    )
  `;
  yield* sql`CREATE INDEX bus_events_created ON bus_events (created_at)`;

  for (const [table, idColumn, keyColumn, parent] of keyedReferences) {
    yield* sql`CREATE INDEX ${sql(`${table}_${keyColumn}`)} ON ${sql(table)} (${sql(keyColumn)})`;
    yield* sql`
      CREATE TRIGGER ${sql(`${table}_${keyColumn}`)} BEFORE INSERT ON ${sql(table)}
      FOR EACH ROW EXECUTE FUNCTION fill_parent_key(${sql.literal(`'${parent}', '${idColumn}', '${keyColumn}'`)})
    `;
  }

  // Every table with an `updated_at`, Better Auth's included.
  const updatable = yield* sql<{ table_name: string }>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'updated_at'
    ORDER BY table_name
  `;
  for (const { table_name: table } of updatable) {
    yield* sql`
      CREATE TRIGGER ${sql(`${table}_updated_at`)} BEFORE UPDATE ON ${sql(table)}
      FOR EACH ROW EXECUTE FUNCTION set_updated_at()
    `;
  }
});
