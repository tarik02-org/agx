import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The whole schema of agx hub's own tables. Better Auth migrates its tables (`users`, `organizations`, `teams`,
 * `members`, `sessions`, the OAuth tables, …) before this runs (`AuthLive.migrate`), so these reference them, and this
 * adds what agx hub keeps on them: an `updated_at` where Better Auth has none. Every constraint is named, so a later
 * migration can drop or replace one by name.
 *
 * Blobs
 * - `blobs`: content of the blob store, addressed by the lowercase hex SHA-256 of `content`; `NULL` content when the
 *   blob is stored in `blob_chunks`.
 * - `blob_chunks`: a streamed blob in chunks, under the upload's `upload_id` while it arrives (`blob_hash` `NULL`),
 *   then promoted to the hash.
 *
 * Clients and their credentials
 * - `clients`: where a user runs harnesses, in the organization every credential of one acts in. `slug` names it in
 *   the context tag `client:<slug>` and never changes; `tags`, `tool_loading` and `manage` are what its sessions
 *   get. A client's OAuth grants are Better Auth's consents and tokens with the client as their `reference_id`.
 * - `api_tokens`: long-lived client credentials. Only the SHA-256 of the secret is kept; `prefix` is its first
 *   characters. Revoking a token deletes it.
 * - `mcp_contexts`: the context each session set with `hub_set_context` (`McpContexts`), with its harness, tags, the
 *   session's grants, and the name and version its agent gave in `initialize`: the endpoint is stateless, so any
 *   replica must find it. A row belongs to one credential (an API token, or an OAuth client's grant for a client) and
 *   the launch the harness belongs to (`X-Agx-Launch`), if any; it goes with the credential.
 * - `used_totp_codes`: TOTP codes a sign-in or setup already took, kept while they could still verify.
 *
 * Configuration
 * - `resources`: one table for every kind; `spec` holds the kind's fields as `Resource.ResourceSpec` JSON.
 *   `owner_user_id` is set on a member's personal resource; `draft` is one still being set up, which nobody gets.
 *   `tags` are the tags people gave it; agx hub's own are computed when it is read.
 * - `instruction_versions`: every saved version of an instructions resource.
 * - `bundles`, `bundle_items`: a bundle's ordered items, each a resource (with the connection its MCP server is used
 *   with), another bundle or a tag.
 * - `rules`: a rule of an owner (`Org`, `Team`, `User`) with `conditions` (`Rule.Conditions`), a mode, `tighten`
 *   (`Rule.Tightenings`) and an optional expiry. `seq` is the creation order, which orders rules within a scope.
 *   One rule per owner, conditions, mode and expiry (`rules_unique_scope`): a second one of
 *   the same adds its targets to the first.
 * - `rule_targets`: a rule's targets, each in one of its lists (`on`, `offer`, `off`), in order (`Configuration` drops
 *   rules left without one).
 * - `config_revisions`: one counter per organization, bumped by triggers on every write to the tables above, which
 *   `hub_apply` compares with the revision the caller last read.
 *
 * Resource, bundle and skill source IDs are slugs people chose, unique per organization, and stable.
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
 * - `approvals`: calls of `ask` tools (`call`) and access requests (`access`) waiting for, or past, the user's
 *   decision. `arguments_hash` is the SHA-256 of the canonical server, tool and arguments a retry must match;
 *   `sealed_arguments` their redacted preview, sealed with `approval:<id>`. At most one pending approval per call and
 *   per access request (`approvals_pending_*`), so replicas taking the same one at once share it.
 * - `audit_events`: the audit log; no arguments. It outlives the clients and resources it names, so it keeps their IDs
 *   without a foreign key, and the client's name as it was. `resource_id` is `NULL` for agx hub's own management
 *   tools; `harness`, `harness_definition`, `agent_name`, `agent_version` and `launch` say which agent made the call,
 *   where known.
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
 * Deleting
 * - Deleting a row deletes it. Foreign keys cascade to what cannot stand without their parent: a bundle's items and a
 *   rule's targets naming a deleted resource or bundle, a resource's connections, secrets and approvals, a client's
 *   tokens, contexts and approvals, a team's rules and credentials, a source's imports and versions.
 *   A skill source whose credential is deleted keeps none (`SET NULL`). Only the audit log keeps what it names, by ID.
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

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  for (const table of authTablesGainingUpdatedAt) {
    yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now()`;
  }

  yield* sql`
    CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.updated_at := now();
      RETURN NEW;
    END $$
  `;

  yield* sql`
    CREATE TABLE blobs (
      hash text NOT NULL,
      size bigint NOT NULL,
      content bytea,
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
      CONSTRAINT blob_chunks_blob_hash_fkey FOREIGN KEY (blob_hash) REFERENCES blobs (hash) ON DELETE CASCADE,
      CONSTRAINT blob_chunks_seq_check CHECK (seq >= 0)
    )
  `;
  yield* sql`CREATE INDEX blob_chunks_blob ON blob_chunks (blob_hash, seq) WHERE blob_hash IS NOT NULL`;
  yield* sql`CREATE INDEX blob_chunks_staging ON blob_chunks (created_at) WHERE blob_hash IS NULL`;

  yield* sql`
    CREATE TABLE clients (
      id text NOT NULL,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      slug text NOT NULL,
      name text NOT NULL,
      tags jsonb NOT NULL DEFAULT '[]',
      tool_loading text NOT NULL DEFAULT 'native',
      manage boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT clients_pkey PRIMARY KEY (id),
      CONSTRAINT clients_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT clients_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT clients_slug_check CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT clients_name_check CHECK (length(name) BETWEEN 1 AND 100),
      CONSTRAINT clients_tags_check CHECK (jsonb_typeof(tags) = 'array'),
      CONSTRAINT clients_tool_loading_check CHECK (tool_loading IN ('native', 'search'))
    )
  `;
  yield* sql`CREATE UNIQUE INDEX clients_user_slug ON clients (user_id, slug)`;
  yield* sql`CREATE UNIQUE INDEX clients_user_name ON clients (user_id, lower(name))`;
  yield* sql`CREATE INDEX clients_organization ON clients (organization_id)`;

  yield* sql`
    CREATE TABLE api_tokens (
      id text NOT NULL,
      client_id text NOT NULL,
      name text NOT NULL,
      prefix text NOT NULL,
      secret_hash text NOT NULL,
      last_used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT api_tokens_pkey PRIMARY KEY (id),
      CONSTRAINT api_tokens_secret_hash_key UNIQUE (secret_hash),
      CONSTRAINT api_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
      CONSTRAINT api_tokens_name_check CHECK (length(name) BETWEEN 1 AND 100),
      CONSTRAINT api_tokens_secret_hash_check CHECK (secret_hash ~ '^[0-9a-f]{64}$')
    )
  `;
  yield* sql`CREATE INDEX api_tokens_client ON api_tokens (client_id)`;

  yield* sql`
    CREATE TABLE mcp_contexts (
      id text NOT NULL,
      user_id text NOT NULL,
      client_id text NOT NULL,
      credential text NOT NULL,
      api_token_id text,
      oauth_client_id text,
      launch text,
      context jsonb NOT NULL,
      tags jsonb NOT NULL DEFAULT '[]',
      grants jsonb NOT NULL DEFAULT '{"resources": [], "tools": []}',
      harness text,
      agent_name text,
      agent_version text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT mcp_contexts_pkey PRIMARY KEY (id),
      CONSTRAINT mcp_contexts_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT mcp_contexts_client_id_fkey FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
      CONSTRAINT mcp_contexts_api_token_id_fkey FOREIGN KEY (api_token_id) REFERENCES api_tokens (id)
        ON DELETE CASCADE,
      CONSTRAINT mcp_contexts_oauth_client_id_fkey FOREIGN KEY (oauth_client_id) REFERENCES oauth_clients (client_id)
        ON DELETE CASCADE,
      CONSTRAINT mcp_contexts_credential_check CHECK (credential IN ('api_token', 'oauth')),
      CONSTRAINT mcp_contexts_credential CHECK (
        (credential = 'api_token' AND api_token_id IS NOT NULL AND oauth_client_id IS NULL)
        OR (credential = 'oauth' AND api_token_id IS NULL AND oauth_client_id IS NOT NULL)
      ),
      CONSTRAINT mcp_contexts_tags_check CHECK (jsonb_typeof(tags) = 'array')
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX mcp_contexts_credential_session
    ON mcp_contexts (client_id, api_token_id, oauth_client_id, launch) NULLS NOT DISTINCT
  `;
  yield* sql`CREATE INDEX mcp_contexts_user ON mcp_contexts (user_id)`;
  yield* sql`CREATE INDEX mcp_contexts_api_token ON mcp_contexts (api_token_id) WHERE api_token_id IS NOT NULL`;
  yield* sql`CREATE INDEX mcp_contexts_oauth_client ON mcp_contexts (oauth_client_id) WHERE oauth_client_id IS NOT NULL`;

  yield* sql`
    CREATE TABLE used_totp_codes (
      user_id text NOT NULL,
      code text NOT NULL,
      expires_at timestamptz NOT NULL,
      CONSTRAINT used_totp_codes_pkey PRIMARY KEY (user_id, code),
      CONSTRAINT used_totp_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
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
      tags jsonb NOT NULL DEFAULT '[]',
      owner_user_id text,
      draft boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT resources_pkey PRIMARY KEY (organization_id, id),
      CONSTRAINT resources_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT resources_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT resources_id_check CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT resources_kind_check CHECK (kind IN ('mcp_server', 'skill', 'instructions', 'prompt')),
      CONSTRAINT resources_name_check CHECK (length(name) BETWEEN 1 AND 200),
      CONSTRAINT resources_draft_personal CHECK (NOT draft OR owner_user_id IS NOT NULL),
      CONSTRAINT resources_tags_check CHECK (jsonb_typeof(tags) = 'array')
    )
  `;
  yield* sql`CREATE INDEX resources_owner ON resources (owner_user_id) WHERE owner_user_id IS NOT NULL`;
  yield* sql`CREATE INDEX resources_tags ON resources USING gin (tags)`;

  yield* sql`
    CREATE TABLE instruction_versions (
      organization_id text NOT NULL,
      resource_id text NOT NULL,
      version integer NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      content text NOT NULL,
      sort_order integer NOT NULL,
      author_id text,
      author_name text,
      message text,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT instruction_versions_pkey PRIMARY KEY (organization_id, resource_id, version),
      CONSTRAINT instruction_versions_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT instruction_versions_version_check CHECK (version >= 1)
    )
  `;

  yield* sql`
    CREATE TABLE bundles (
      organization_id text NOT NULL,
      id text NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT bundles_pkey PRIMARY KEY (organization_id, id),
      CONSTRAINT bundles_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT bundles_id_check CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT bundles_name_check CHECK (length(name) BETWEEN 1 AND 200)
    )
  `;
  yield* sql`
    CREATE TABLE bundle_items (
      organization_id text NOT NULL,
      bundle_id text NOT NULL,
      position integer NOT NULL,
      resource_id text,
      connection_name text,
      child_bundle_id text,
      tag text,
      CONSTRAINT bundle_items_pkey PRIMARY KEY (organization_id, bundle_id, position),
      CONSTRAINT bundle_items_bundle_fkey FOREIGN KEY (organization_id, bundle_id)
        REFERENCES bundles (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT bundle_items_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT bundle_items_child_bundle_fkey FOREIGN KEY (organization_id, child_bundle_id)
        REFERENCES bundles (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT bundle_items_position_check CHECK (position >= 0),
      CONSTRAINT bundle_items_one_target CHECK (num_nonnulls(resource_id, child_bundle_id, tag) = 1),
      CONSTRAINT bundle_items_connection_name CHECK (
        connection_name IS NULL OR (resource_id IS NOT NULL AND connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$')
      )
    )
  `;
  yield* sql`CREATE INDEX bundle_items_resource ON bundle_items (organization_id, resource_id)`;
  yield* sql`CREATE INDEX bundle_items_child_bundle ON bundle_items (organization_id, child_bundle_id)`;

  yield* sql`
    CREATE TABLE rules (
      id text NOT NULL,
      seq bigint GENERATED ALWAYS AS IDENTITY,
      organization_id text NOT NULL,
      owner text NOT NULL,
      team_id text,
      user_id text,
      conditions jsonb NOT NULL DEFAULT '{}',
      mode text NOT NULL,
      tighten jsonb NOT NULL DEFAULT '{}',
      expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT rules_pkey PRIMARY KEY (id),
      CONSTRAINT rules_seq_key UNIQUE (seq),
      CONSTRAINT rules_organization_id_id_key UNIQUE (organization_id, id),
      CONSTRAINT rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT rules_team_id_fkey FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE CASCADE,
      CONSTRAINT rules_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT rules_owner CHECK (
        (owner = 'org' AND team_id IS NULL AND user_id IS NULL)
        OR (owner = 'team' AND team_id IS NOT NULL AND user_id IS NULL)
        OR (owner = 'user' AND team_id IS NULL AND user_id IS NOT NULL)
      ),
      CONSTRAINT rules_conditions CHECK (jsonb_typeof(conditions) = 'object'),
      CONSTRAINT rules_mode_check CHECK (mode IN ('enforce', 'default', 'optional')),
      CONSTRAINT rules_mode CHECK (mode = 'default' OR owner IN ('org', 'team')),
      CONSTRAINT rules_tighten CHECK (jsonb_typeof(tighten) = 'object')
    )
  `;
  // The conditions by their hash: equal conditions are equal JSON (`Rule.conditionsOf` sorts every list), and a
  // long list of paths would not fit a B-tree entry.
  yield* sql`
    CREATE UNIQUE INDEX rules_unique_scope
    ON rules (organization_id, owner, team_id, user_id, (md5(conditions::text)), mode, expires_at)
    NULLS NOT DISTINCT
  `;
  yield* sql`CREATE INDEX rules_organization ON rules (organization_id, owner) WHERE user_id IS NULL`;
  yield* sql`CREATE INDEX rules_user ON rules (user_id) WHERE user_id IS NOT NULL`;
  yield* sql`CREATE INDEX rules_team ON rules (team_id) WHERE team_id IS NOT NULL`;
  yield* sql`CREATE INDEX rules_expires ON rules (expires_at) WHERE expires_at IS NOT NULL`;
  yield* sql`
    CREATE TABLE rule_targets (
      organization_id text NOT NULL,
      rule_id text NOT NULL,
      list text NOT NULL,
      position integer NOT NULL,
      resource_id text,
      connection_name text,
      bundle_id text,
      tag text,
      CONSTRAINT rule_targets_pkey PRIMARY KEY (rule_id, position),
      -- A target is in one list of a rule at most.
      CONSTRAINT rule_targets_one_list UNIQUE NULLS NOT DISTINCT (rule_id, resource_id, connection_name, bundle_id, tag),
      CONSTRAINT rule_targets_rule_fkey FOREIGN KEY (organization_id, rule_id)
        REFERENCES rules (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT rule_targets_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT rule_targets_bundle_fkey FOREIGN KEY (organization_id, bundle_id)
        REFERENCES bundles (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT rule_targets_list_check CHECK (list IN ('on', 'offer', 'off')),
      CONSTRAINT rule_targets_position_check CHECK (position >= 0),
      CONSTRAINT rule_targets_one_target CHECK (num_nonnulls(resource_id, bundle_id, tag) = 1),
      CONSTRAINT rule_targets_connection_name CHECK (
        connection_name IS NULL OR (resource_id IS NOT NULL AND connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$')
      )
    )
  `;
  yield* sql`CREATE INDEX rule_targets_resource ON rule_targets (organization_id, resource_id)`;
  yield* sql`CREATE INDEX rule_targets_bundle ON rule_targets (organization_id, bundle_id)`;

  yield* sql`
    CREATE TABLE config_revisions (
      organization_id text NOT NULL,
      revision bigint NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT config_revisions_pkey PRIMARY KEY (organization_id),
      CONSTRAINT config_revisions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE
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
    CREATE TABLE upstream_credentials (
      id text NOT NULL,
      organization_id text NOT NULL,
      owner text NOT NULL,
      user_id text,
      team_id text,
      resource_id text,
      connection_name text,
      auth_method text,
      position integer,
      name text NOT NULL,
      kind text NOT NULL,
      sealed bytea NOT NULL,
      header_names jsonb NOT NULL DEFAULT '[]',
      oauth_state jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT upstream_credentials_pkey PRIMARY KEY (id),
      CONSTRAINT upstream_credentials_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT upstream_credentials_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT upstream_credentials_team_id_fkey FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE CASCADE,
      CONSTRAINT upstream_credentials_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT upstream_credentials_owner_check CHECK (owner IN ('user', 'org', 'team')),
      CONSTRAINT upstream_credentials_owner CHECK (
        (owner = 'user' AND user_id IS NOT NULL AND team_id IS NULL
          AND (resource_id IS NOT NULL OR kind IN ('bearer', 'headers')))
        OR (owner = 'org' AND user_id IS NULL AND team_id IS NULL AND resource_id IS NULL)
        OR (owner = 'team' AND user_id IS NULL AND team_id IS NOT NULL AND resource_id IS NULL)
      ),
      CONSTRAINT upstream_credentials_connection_name CHECK (
        (owner = 'user' AND resource_id IS NOT NULL) = (connection_name IS NOT NULL)
        AND (connection_name IS NULL OR connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$')
      ),
      CONSTRAINT upstream_credentials_auth_method CHECK (
        owner <> 'user' OR resource_id IS NULL OR auth_method IS NOT NULL
      ),
      CONSTRAINT upstream_credentials_name_check CHECK (length(name) BETWEEN 1 AND 200),
      CONSTRAINT upstream_credentials_kind_check CHECK (kind IN ('none', 'bearer', 'headers', 'oauth')),
      CONSTRAINT upstream_credentials_oauth_state CHECK ((kind = 'oauth') = (oauth_state IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX upstream_credentials_personal
    ON upstream_credentials (user_id, organization_id, resource_id, connection_name)
    WHERE owner = 'user'
  `;
  yield* sql`CREATE INDEX upstream_credentials_organization ON upstream_credentials (organization_id)`;
  yield* sql`CREATE INDEX upstream_credentials_resource ON upstream_credentials (organization_id, resource_id)`;
  yield* sql`CREATE INDEX upstream_credentials_team ON upstream_credentials (team_id) WHERE team_id IS NOT NULL`;
  yield* sql`
    CREATE TABLE upstream_oauth_flows (
      state text NOT NULL,
      credential_id text NOT NULL,
      user_id text NOT NULL,
      sealed bytea NOT NULL,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT upstream_oauth_flows_pkey PRIMARY KEY (state),
      CONSTRAINT upstream_oauth_flows_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES upstream_credentials (id)
        ON DELETE CASCADE,
      CONSTRAINT upstream_oauth_flows_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
  `;
  yield* sql`CREATE INDEX upstream_oauth_flows_expires ON upstream_oauth_flows (expires_at)`;
  yield* sql`CREATE INDEX upstream_oauth_flows_credential ON upstream_oauth_flows (credential_id)`;
  yield* sql`
    CREATE TABLE upstream_server_secrets (
      organization_id text NOT NULL,
      resource_id text NOT NULL,
      method_key text NOT NULL,
      sealed bytea NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT upstream_server_secrets_pkey PRIMARY KEY (organization_id, resource_id, method_key),
      CONSTRAINT upstream_server_secrets_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE TABLE upstream_oauth_clients (
      organization_id text NOT NULL,
      resource_id text NOT NULL,
      user_id text NOT NULL,
      issuer text NOT NULL,
      redirect_uri text NOT NULL,
      sealed bytea NOT NULL,
      granted_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT upstream_oauth_clients_pkey PRIMARY KEY (organization_id, resource_id, user_id),
      CONSTRAINT upstream_oauth_clients_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT upstream_oauth_clients_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE TABLE secret_requests (
      id text NOT NULL,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      resource_id text NOT NULL,
      connection_name text NOT NULL,
      kind text NOT NULL,
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT secret_requests_pkey PRIMARY KEY (id),
      CONSTRAINT secret_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT secret_requests_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT secret_requests_kind_check CHECK (kind IN ('bearer', 'headers'))
    )
  `;
  yield* sql`CREATE INDEX secret_requests_expires ON secret_requests (expires_at)`;

  yield* sql`
    CREATE TABLE approvals (
      id text NOT NULL,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      client_id text NOT NULL,
      context_id text,
      kind text NOT NULL,
      resource_id text,
      connection_name text,
      tool text NOT NULL,
      arguments_hash text NOT NULL,
      sealed_arguments bytea,
      reason text,
      place jsonb,
      status text NOT NULL,
      granted text,
      decided_at timestamptz,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT approvals_pkey PRIMARY KEY (id),
      CONSTRAINT approvals_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT approvals_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT approvals_client_id_fkey FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
      CONSTRAINT approvals_context_id_fkey FOREIGN KEY (context_id) REFERENCES mcp_contexts (id)
        ON DELETE CASCADE,
      CONSTRAINT approvals_resource_fkey FOREIGN KEY (organization_id, resource_id)
        REFERENCES resources (organization_id, id) ON DELETE CASCADE,
      CONSTRAINT approvals_kind_check CHECK (kind IN ('call', 'access')),
      CONSTRAINT approvals_status_check CHECK (status IN ('pending', 'approved', 'denied', 'used')),
      CONSTRAINT approvals_granted_check CHECK (granted IN ('once', 'session', 'hours', 'always')),
      CONSTRAINT approvals_access CHECK (
        kind = 'call'
        OR (resource_id IS NOT NULL AND connection_name IS NOT NULL AND place IS NOT NULL AND context_id IS NOT NULL)
      )
    )
  `;
  yield* sql`CREATE INDEX approvals_user ON approvals (user_id, created_at DESC)`;
  yield* sql`CREATE INDEX approvals_client ON approvals (client_id)`;
  yield* sql`CREATE INDEX approvals_context ON approvals (context_id) WHERE context_id IS NOT NULL`;
  yield* sql`CREATE INDEX approvals_resource ON approvals (organization_id, resource_id)`;
  yield* sql`CREATE INDEX approvals_expires ON approvals (expires_at)`;
  yield* sql`
    CREATE UNIQUE INDEX approvals_pending_call ON approvals
      (organization_id, user_id, client_id, resource_id, tool, arguments_hash) NULLS NOT DISTINCT
    WHERE kind = 'call' AND status = 'pending'
  `;
  yield* sql`
    CREATE UNIQUE INDEX approvals_pending_access ON approvals
      (organization_id, user_id, context_id, resource_id, connection_name)
    WHERE kind = 'access' AND status = 'pending'
  `;
  yield* sql`
    CREATE TABLE audit_events (
      id bigint GENERATED ALWAYS AS IDENTITY,
      organization_id text NOT NULL,
      user_id text NOT NULL,
      client_id text,
      client_name text,
      harness text,
      harness_definition text,
      agent_name text,
      agent_version text,
      launch text,
      resource_id text,
      tool text NOT NULL,
      outcome text NOT NULL,
      duration_ms integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT audit_events_pkey PRIMARY KEY (id),
      CONSTRAINT audit_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT audit_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT audit_events_outcome_check CHECK (
        outcome IN ('ok', 'error', 'failed', 'cancelled', 'timed_out', 'blocked', 'approval_required', 'denied')
      ),
      CONSTRAINT audit_events_duration_ms_check CHECK (duration_ms >= 0)
    )
  `;
  yield* sql`CREATE INDEX audit_events_organization ON audit_events (organization_id, created_at DESC)`;
  yield* sql`CREATE INDEX audit_events_user ON audit_events (user_id, created_at DESC)`;
  yield* sql`CREATE INDEX audit_events_created ON audit_events (created_at)`;

  yield* sql`
    CREATE TABLE skill_sources (
      organization_id text NOT NULL,
      id text NOT NULL,
      kind text NOT NULL,
      name text NOT NULL,
      owner_user_id text,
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
      CONSTRAINT skill_sources_pkey PRIMARY KEY (organization_id, id),
      CONSTRAINT skill_sources_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations (id)
        ON DELETE CASCADE,
      CONSTRAINT skill_sources_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT skill_sources_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES upstream_credentials (id)
        ON DELETE SET NULL,
      CONSTRAINT skill_sources_id_check CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT skill_sources_kind_check CHECK (kind IN ('git', 'local')),
      CONSTRAINT skill_sources_name_check CHECK (length(name) BETWEEN 1 AND 200),
      CONSTRAINT skill_sources_policy_check CHECK (policy IN ('pinned', 'branch', 'semver')),
      CONSTRAINT skill_sources_git_spec CHECK (
        (kind = 'git') = (repository_url IS NOT NULL AND policy IS NOT NULL AND ref IS NOT NULL)
      )
    )
  `;
  yield* sql`CREATE INDEX skill_sources_tracking ON skill_sources (last_checked_at) WHERE policy <> 'pinned'`;
  yield* sql`CREATE INDEX skill_sources_credential ON skill_sources (credential_id) WHERE credential_id IS NOT NULL`;
  yield* sql`
    CREATE TABLE skill_imports (
      organization_id text NOT NULL,
      source_id text NOT NULL,
      commit_sha text NOT NULL,
      seq bigint GENERATED ALWAYS AS IDENTITY,
      resolved_ref text NOT NULL,
      problems jsonb NOT NULL DEFAULT '[]',
      author_id text,
      author_name text,
      message text,
      imported_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT skill_imports_pkey PRIMARY KEY (organization_id, source_id, commit_sha),
      CONSTRAINT skill_imports_source_fkey FOREIGN KEY (organization_id, source_id)
        REFERENCES skill_sources (organization_id, id) ON DELETE CASCADE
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
      CONSTRAINT skill_versions_pkey PRIMARY KEY (organization_id, source_id, commit_sha, skill_name),
      CONSTRAINT skill_versions_import_fkey FOREIGN KEY (organization_id, source_id, commit_sha)
        REFERENCES skill_imports (organization_id, source_id, commit_sha) ON DELETE CASCADE,
      CONSTRAINT skill_versions_origin CHECK (
        (origin_source_id IS NULL) = (origin_skill_name IS NULL) AND (origin_source_id IS NULL) = (origin_commit IS NULL)
      )
    )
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
