-- The schema of a database of agx hub before 0.3, as the migrations 0001 to 0009 left it, with Better Auth's tables as
-- `Auth.migrate` left them: `pg_dump --schema-only --no-owner --no-privileges` of PostgreSQL 17, less the line clearing
-- `search_path` and psql's `\restrict` guards, then the migrations it recorded. `Upgrade.test.ts` loads it to check
-- that `scripts/Upgrade.ts` brings such a database to the schema of now, keeping its rows.

--
-- PostgreSQL database dump
--

-- Dumped from database version 17.12
-- Dumped by pg_dump version 17.12

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: bump_config_revision(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.bump_config_revision() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE org text;
    BEGIN
      IF TG_OP = 'DELETE' THEN org := OLD.organization_id; ELSE org := NEW.organization_id; END IF;
      INSERT INTO config_revisions (organization_id, revision)
      SELECT org, 1 WHERE EXISTS (SELECT 1 FROM organizations WHERE id = org)
      ON CONFLICT (organization_id) DO UPDATE SET revision = config_revisions.revision + 1;
      RETURN NULL;
    END $$;

--
-- Name: fill_parent_key(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fill_parent_key() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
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
    END $_$;

--
-- Name: set_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      NEW.updated_at := now();
      RETURN NEW;
    END $$;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.accounts (
    id text NOT NULL,
    account_id text NOT NULL,
    provider_id text NOT NULL,
    user_id text NOT NULL,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp with time zone,
    refresh_token_expires_at timestamp with time zone,
    scope text,
    password text,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

--
-- Name: api_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_tokens (
    id text NOT NULL,
    user_id text NOT NULL,
    machine_id text NOT NULL,
    name text NOT NULL,
    prefix text NOT NULL,
    secret_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    manage boolean DEFAULT false NOT NULL,
    tool_loading text DEFAULT 'native'::text NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT api_tokens_name_check CHECK (((length(name) >= 1) AND (length(name) <= 100))),
    CONSTRAINT api_tokens_secret_hash_check CHECK ((secret_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT api_tokens_tags_check CHECK ((jsonb_typeof(tags) = 'array'::text)),
    CONSTRAINT api_tokens_tool_loading_check CHECK ((tool_loading = ANY (ARRAY['native'::text, 'search'::text])))
);

--
-- Name: blob_chunks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.blob_chunks (
    upload_id text NOT NULL,
    seq integer NOT NULL,
    blob_hash text,
    content bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT blob_chunks_seq_check CHECK ((seq >= 0))
);

--
-- Name: blobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.blobs (
    hash text NOT NULL,
    content bytea,
    size bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT blobs_hash_check CHECK ((hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT blobs_size_check CHECK ((size >= 0))
);

--
-- Name: bundle_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bundle_items (
    organization_id text NOT NULL,
    bundle_id text NOT NULL,
    "position" integer NOT NULL,
    resource_id text,
    child_bundle_id text,
    tag text,
    connection_name text,
    bundle_key bigint NOT NULL,
    resource_key bigint,
    child_bundle_key bigint,
    CONSTRAINT bundle_items_child_bundle_key_check CHECK (((child_bundle_id IS NULL) = (child_bundle_key IS NULL))),
    CONSTRAINT bundle_items_connection_name CHECK (((connection_name IS NULL) OR ((resource_id IS NOT NULL) AND (connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$'::text)))),
    CONSTRAINT bundle_items_one_target CHECK ((num_nonnulls(resource_id, child_bundle_id, tag) = 1)),
    CONSTRAINT bundle_items_position_check CHECK (("position" >= 0)),
    CONSTRAINT bundle_items_resource_key_check CHECK (((resource_id IS NULL) = (resource_key IS NULL)))
);

--
-- Name: bundles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bundles (
    organization_id text NOT NULL,
    id text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    key bigint NOT NULL,
    CONSTRAINT bundles_id_check CHECK ((id ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text)),
    CONSTRAINT bundles_name_check CHECK (((length(name) >= 1) AND (length(name) <= 200)))
);

--
-- Name: bundles_key_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.bundles ALTER COLUMN key ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.bundles_key_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: bus_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bus_events (
    id bigint NOT NULL,
    payload text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

--
-- Name: bus_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.bus_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.bus_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: config_revisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.config_revisions (
    organization_id text NOT NULL,
    revision bigint NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: effect_sql_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.effect_sql_migrations (
    migration_id integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    name text NOT NULL
);

--
-- Name: instruction_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.instruction_versions (
    resource_key bigint NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    content text NOT NULL,
    sort_order integer NOT NULL,
    author_id text,
    author_name text,
    message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT instruction_versions_version_positive CHECK ((version >= 1))
);

--
-- Name: invitations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.invitations (
    id text NOT NULL,
    organization_id text NOT NULL,
    email text NOT NULL,
    role text,
    team_id text,
    status text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    inviter_id text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: machines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.machines (
    id text NOT NULL,
    user_id text NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id text NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT machines_name_check CHECK (((length(name) >= 1) AND (length(name) <= 100))),
    CONSTRAINT machines_tags_check CHECK ((jsonb_typeof(tags) = 'array'::text))
);

--
-- Name: mcp_contexts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.mcp_contexts (
    key text NOT NULL,
    user_id text NOT NULL,
    context jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    harness text,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    grants jsonb DEFAULT '{"tools": [], "resources": []}'::jsonb NOT NULL,
    client_name text,
    client_version text,
    CONSTRAINT mcp_contexts_tags_check CHECK ((jsonb_typeof(tags) = 'array'::text))
);

--
-- Name: members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.members (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: oauth_access_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_access_tokens (
    id text NOT NULL,
    token text NOT NULL,
    client_id text NOT NULL,
    session_id text,
    user_id text,
    reference_id text,
    authorization_code_id text,
    resources jsonb,
    requested_user_info_claims jsonb,
    refresh_id text,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    confirmation jsonb,
    scopes jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: oauth_client_assertions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_client_assertions (
    id text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

--
-- Name: oauth_client_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_client_resources (
    id text NOT NULL,
    client_id text NOT NULL,
    resource_id text NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone
);

--
-- Name: oauth_clients; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_clients (
    id text NOT NULL,
    client_id text NOT NULL,
    client_secret text,
    client_discovery_id text,
    disabled boolean,
    skip_consent boolean,
    enable_end_session boolean,
    subject_type text,
    scopes jsonb,
    client_credentials_scopes jsonb,
    user_id text,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    name text,
    uri text,
    icon text,
    contacts jsonb,
    tos text,
    policy text,
    software_id text,
    software_version text,
    software_statement text,
    redirect_uris jsonb NOT NULL,
    post_logout_redirect_uris jsonb,
    backchannel_logout_uri text,
    backchannel_logout_session_required boolean,
    token_endpoint_auth_method text,
    application_type text,
    jwks text,
    jwks_uri text,
    grant_types jsonb,
    response_types jsonb,
    require_pkce boolean,
    dpop_bound_access_tokens boolean,
    reference_id text,
    metadata jsonb
);

--
-- Name: oauth_consents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_consents (
    id text NOT NULL,
    client_id text NOT NULL,
    user_id text,
    reference_id text,
    resources jsonb,
    requested_user_info_claims jsonb,
    scopes jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

--
-- Name: oauth_grant_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_grant_settings (
    user_id text NOT NULL,
    client_id text NOT NULL,
    machine_id text NOT NULL,
    tool_loading text DEFAULT 'native'::text NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT oauth_grant_settings_tags_check CHECK ((jsonb_typeof(tags) = 'array'::text)),
    CONSTRAINT oauth_grant_settings_tool_loading_check CHECK ((tool_loading = ANY (ARRAY['native'::text, 'search'::text])))
);

--
-- Name: oauth_refresh_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_refresh_tokens (
    id text NOT NULL,
    token text NOT NULL,
    client_id text NOT NULL,
    session_id text,
    user_id text NOT NULL,
    reference_id text,
    authorization_code_id text,
    resources jsonb,
    requested_user_info_claims jsonb,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    rotated_at timestamp with time zone,
    rotation_replay_response text,
    rotation_replay_expires_at timestamp with time zone,
    auth_time timestamp with time zone,
    confirmation jsonb,
    scopes jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: oauth_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_resources (
    id text NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    access_token_ttl integer,
    refresh_token_ttl integer,
    signing_algorithm text,
    signing_key_id text,
    allowed_scopes jsonb,
    custom_claims jsonb,
    dpop_bound_access_tokens_required boolean,
    disabled boolean,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    policy_version integer,
    metadata jsonb
);

--
-- Name: organizations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organizations (
    id text NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    logo text,
    created_at timestamp with time zone NOT NULL,
    metadata text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: passkeys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.passkeys (
    id text NOT NULL,
    name text,
    public_key text NOT NULL,
    user_id text NOT NULL,
    credential_id text NOT NULL,
    counter integer NOT NULL,
    device_type text NOT NULL,
    backed_up boolean NOT NULL,
    transports text,
    created_at timestamp with time zone,
    aaguid text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.resources (
    organization_id text NOT NULL,
    id text NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    spec jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    owner_user_id text,
    draft boolean DEFAULT false NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    deleted_at timestamp with time zone,
    key bigint NOT NULL,
    CONSTRAINT resources_draft_personal CHECK (((NOT draft) OR (owner_user_id IS NOT NULL))),
    CONSTRAINT resources_id_check CHECK ((id ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text)),
    CONSTRAINT resources_kind_check CHECK ((kind = ANY (ARRAY['McpServer'::text, 'Skill'::text, 'Instructions'::text, 'Prompt'::text]))),
    CONSTRAINT resources_name_check CHECK (((length(name) >= 1) AND (length(name) <= 200))),
    CONSTRAINT resources_tags_check CHECK ((jsonb_typeof(tags) = 'array'::text))
);

--
-- Name: resources_key_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.resources ALTER COLUMN key ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.resources_key_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rule_targets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.rule_targets (
    organization_id text NOT NULL,
    rule_id text NOT NULL,
    "position" integer NOT NULL,
    resource_id text,
    bundle_id text,
    tag text,
    connection_name text,
    resource_key bigint,
    bundle_key bigint,
    CONSTRAINT rule_targets_bundle_key_check CHECK (((bundle_id IS NULL) = (bundle_key IS NULL))),
    CONSTRAINT rule_targets_connection_name CHECK (((connection_name IS NULL) OR ((resource_id IS NOT NULL) AND (connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$'::text)))),
    CONSTRAINT rule_targets_one_target CHECK ((num_nonnulls(resource_id, bundle_id, tag) = 1)),
    CONSTRAINT rule_targets_position_check CHECK (("position" >= 0)),
    CONSTRAINT rule_targets_resource_key_check CHECK (((resource_id IS NULL) = (resource_key IS NULL)))
);

--
-- Name: rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.rules (
    id text NOT NULL,
    seq bigint NOT NULL,
    organization_id text NOT NULL,
    owner text NOT NULL,
    team_id text,
    user_id text,
    action text NOT NULL,
    mode text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    conditions jsonb DEFAULT '{}'::jsonb NOT NULL,
    tighten jsonb DEFAULT '{}'::jsonb NOT NULL,
    expires_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT rules_action_check CHECK ((action = ANY (ARRAY['add'::text, 'request'::text, 'remove'::text]))),
    CONSTRAINT rules_conditions CHECK ((jsonb_typeof(conditions) = 'object'::text)),
    CONSTRAINT rules_mode CHECK (((mode = 'default'::text) OR ((action = 'add'::text) AND (owner = ANY (ARRAY['Org'::text, 'Team'::text]))))),
    CONSTRAINT rules_mode_check CHECK ((mode = ANY (ARRAY['enforce'::text, 'default'::text, 'optional'::text]))),
    CONSTRAINT rules_owner CHECK ((((owner = 'Org'::text) AND (team_id IS NULL) AND (user_id IS NULL)) OR ((owner = 'Team'::text) AND (team_id IS NOT NULL) AND (user_id IS NULL)) OR ((owner = 'User'::text) AND (team_id IS NULL) AND (user_id IS NOT NULL)))),
    CONSTRAINT rules_tighten CHECK (((jsonb_typeof(tighten) = 'object'::text) AND ((action <> 'remove'::text) OR (tighten = '{}'::jsonb))))
);

--
-- Name: rules_seq_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.rules ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.rules_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: secret_requests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.secret_requests (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id text NOT NULL,
    resource_id text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    connection_name text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    resource_key bigint NOT NULL,
    CONSTRAINT secret_requests_kind_check CHECK ((kind = ANY (ARRAY['bearer'::text, 'headers'::text])))
);

--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    token text NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    ip_address text,
    user_agent text,
    user_id text NOT NULL,
    active_organization_id text,
    active_team_id text
);

--
-- Name: skill_imports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skill_imports (
    organization_id text NOT NULL,
    source_id text NOT NULL,
    commit_sha text NOT NULL,
    resolved_ref text NOT NULL,
    problems jsonb DEFAULT '[]'::jsonb NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    seq bigint NOT NULL,
    author_id text,
    author_name text,
    message text,
    source_key bigint NOT NULL
);

--
-- Name: skill_imports_seq_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.skill_imports ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.skill_imports_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: skill_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skill_sources (
    organization_id text NOT NULL,
    id text NOT NULL,
    name text NOT NULL,
    repository_url text,
    subpath text DEFAULT ''::text NOT NULL,
    policy text,
    ref text,
    credential_id text,
    locked_commit text,
    latest_commit text,
    last_checked_at timestamp with time zone,
    last_check_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    kind text DEFAULT 'git'::text NOT NULL,
    owner_user_id text,
    deleted_at timestamp with time zone,
    key bigint NOT NULL,
    CONSTRAINT skill_sources_git_spec CHECK (((kind = 'git'::text) = ((repository_url IS NOT NULL) AND (policy IS NOT NULL) AND (ref IS NOT NULL)))),
    CONSTRAINT skill_sources_id_check CHECK ((id ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text)),
    CONSTRAINT skill_sources_kind_check CHECK ((kind = ANY (ARRAY['git'::text, 'local'::text]))),
    CONSTRAINT skill_sources_name_check CHECK (((length(name) >= 1) AND (length(name) <= 200))),
    CONSTRAINT skill_sources_policy_check CHECK ((policy = ANY (ARRAY['pinned'::text, 'branch'::text, 'semver'::text])))
);

--
-- Name: skill_sources_key_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.skill_sources ALTER COLUMN key ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.skill_sources_key_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: skill_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skill_versions (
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
    CONSTRAINT skill_versions_origin CHECK ((((origin_source_id IS NULL) = (origin_skill_name IS NULL)) AND ((origin_source_id IS NULL) = (origin_commit IS NULL))))
);

--
-- Name: team_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.team_members (
    id text NOT NULL,
    team_id text NOT NULL,
    user_id text NOT NULL,
    membership_key text,
    created_at timestamp with time zone
);

--
-- Name: teams; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.teams (
    id text NOT NULL,
    name text NOT NULL,
    member_count integer NOT NULL,
    organization_id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    deleted_at timestamp with time zone
);

--
-- Name: tool_approvals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tool_approvals (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id text NOT NULL,
    machine_id text NOT NULL,
    resource_id text,
    tool text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_at timestamp with time zone,
    expires_at timestamp with time zone NOT NULL,
    arguments_hash text NOT NULL,
    sealed_arguments bytea,
    kind text DEFAULT 'call'::text NOT NULL,
    connection_name text,
    reason text,
    place jsonb,
    context_key text,
    granted text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    resource_key bigint,
    CONSTRAINT tool_approvals_access CHECK (((kind = 'call'::text) OR ((resource_id IS NOT NULL) AND (connection_name IS NOT NULL) AND (place IS NOT NULL)))),
    CONSTRAINT tool_approvals_granted_check CHECK ((granted = ANY (ARRAY['once'::text, 'session'::text, 'hours'::text, 'always'::text]))),
    CONSTRAINT tool_approvals_kind_check CHECK ((kind = ANY (ARRAY['call'::text, 'access'::text]))),
    CONSTRAINT tool_approvals_resource_key_check CHECK (((resource_id IS NULL) = (resource_key IS NULL))),
    CONSTRAINT tool_approvals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'denied'::text, 'used'::text])))
);

--
-- Name: tool_calls; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tool_calls (
    id bigint NOT NULL,
    organization_id text NOT NULL,
    user_id text NOT NULL,
    machine_id text,
    resource_id text,
    tool text NOT NULL,
    outcome text NOT NULL,
    duration_ms integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    harness text,
    harness_name text,
    client_version text,
    session text,
    CONSTRAINT tool_calls_duration_ms_check CHECK ((duration_ms >= 0)),
    CONSTRAINT tool_calls_outcome_check CHECK ((outcome = ANY (ARRAY['ok'::text, 'error'::text, 'failed'::text, 'cancelled'::text, 'timed_out'::text, 'blocked'::text, 'approval_required'::text, 'denied'::text])))
);

--
-- Name: tool_calls_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tool_calls ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.tool_calls_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: two_factors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.two_factors (
    id text NOT NULL,
    secret text NOT NULL,
    backup_codes text NOT NULL,
    user_id text NOT NULL,
    verified boolean,
    failed_verification_count integer,
    locked_until timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: upstream_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.upstream_credentials (
    id text NOT NULL,
    organization_id text NOT NULL,
    owner text NOT NULL,
    user_id text,
    team_id text,
    resource_id text,
    name text NOT NULL,
    kind text NOT NULL,
    sealed bytea,
    header_names jsonb DEFAULT '[]'::jsonb NOT NULL,
    oauth_state jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    auth_method text,
    connection_name text,
    deleted_at timestamp with time zone,
    resource_key bigint,
    "position" integer,
    CONSTRAINT upstream_credentials_auth_method CHECK (((owner <> 'User'::text) OR (resource_id IS NULL) OR (auth_method IS NOT NULL))),
    CONSTRAINT upstream_credentials_connection_name CHECK (((((owner = 'User'::text) AND (resource_id IS NOT NULL)) = (connection_name IS NOT NULL)) AND ((connection_name IS NULL) OR (connection_name ~ '^[a-z0-9][a-z0-9-]{0,31}$'::text)))),
    CONSTRAINT upstream_credentials_kind_check CHECK ((kind = ANY (ARRAY['none'::text, 'bearer'::text, 'headers'::text, 'oauth'::text]))),
    CONSTRAINT upstream_credentials_name_check CHECK (((length(name) >= 1) AND (length(name) <= 200))),
    CONSTRAINT upstream_credentials_oauth_state CHECK (((sealed IS NULL) OR ((kind = 'oauth'::text) = (oauth_state IS NOT NULL)))),
    CONSTRAINT upstream_credentials_owner CHECK ((((owner = 'User'::text) AND (user_id IS NOT NULL) AND (team_id IS NULL) AND ((resource_id IS NOT NULL) OR (kind = ANY (ARRAY['bearer'::text, 'headers'::text])))) OR ((owner = 'Org'::text) AND (user_id IS NULL) AND (team_id IS NULL) AND (resource_id IS NULL)) OR ((owner = 'Team'::text) AND (user_id IS NULL) AND (team_id IS NOT NULL) AND (resource_id IS NULL)))),
    CONSTRAINT upstream_credentials_owner_check CHECK ((owner = ANY (ARRAY['User'::text, 'Org'::text, 'Team'::text]))),
    CONSTRAINT upstream_credentials_resource_key_check CHECK (((resource_id IS NULL) = (resource_key IS NULL))),
    CONSTRAINT upstream_credentials_sealed CHECK (((sealed IS NOT NULL) OR (deleted_at IS NOT NULL)))
);

--
-- Name: upstream_oauth_clients; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.upstream_oauth_clients (
    organization_id text NOT NULL,
    user_id text NOT NULL,
    resource_id text NOT NULL,
    issuer text NOT NULL,
    redirect_uri text NOT NULL,
    sealed bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    resource_key bigint NOT NULL,
    granted_at timestamp with time zone
);

--
-- Name: upstream_oauth_flows; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.upstream_oauth_flows (
    state text NOT NULL,
    credential_id text NOT NULL,
    user_id text NOT NULL,
    sealed bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: upstream_server_secrets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.upstream_server_secrets (
    organization_id text NOT NULL,
    resource_id text NOT NULL,
    sealed bytea NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    method_key text NOT NULL,
    resource_key bigint NOT NULL
);

--
-- Name: used_totp_codes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.used_totp_codes (
    user_id text NOT NULL,
    code text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean NOT NULL,
    image text,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    two_factor_enabled boolean
);

--
-- Name: verifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.verifications (
    id text NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: accounts accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (id);

--
-- Name: api_tokens api_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_pkey PRIMARY KEY (id);

--
-- Name: api_tokens api_tokens_secret_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_secret_hash_key UNIQUE (secret_hash);

--
-- Name: blob_chunks blob_chunks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.blob_chunks
    ADD CONSTRAINT blob_chunks_pkey PRIMARY KEY (upload_id, seq);

--
-- Name: blobs blobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.blobs
    ADD CONSTRAINT blobs_pkey PRIMARY KEY (hash);

--
-- Name: bundle_items bundle_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_items
    ADD CONSTRAINT bundle_items_pkey PRIMARY KEY (bundle_key, "position");

--
-- Name: bundles bundles_key_organization_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundles
    ADD CONSTRAINT bundles_key_organization_id_id_key UNIQUE (key, organization_id, id);

--
-- Name: bundles bundles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundles
    ADD CONSTRAINT bundles_pkey PRIMARY KEY (key);

--
-- Name: bus_events bus_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bus_events
    ADD CONSTRAINT bus_events_pkey PRIMARY KEY (id);

--
-- Name: config_revisions config_revisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.config_revisions
    ADD CONSTRAINT config_revisions_pkey PRIMARY KEY (organization_id);

--
-- Name: effect_sql_migrations effect_sql_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.effect_sql_migrations
    ADD CONSTRAINT effect_sql_migrations_pkey PRIMARY KEY (migration_id);

--
-- Name: instruction_versions instruction_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.instruction_versions
    ADD CONSTRAINT instruction_versions_pkey PRIMARY KEY (resource_key, version);

--
-- Name: invitations invitations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_pkey PRIMARY KEY (id);

--
-- Name: machines machines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machines
    ADD CONSTRAINT machines_pkey PRIMARY KEY (id);

--
-- Name: mcp_contexts mcp_contexts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mcp_contexts
    ADD CONSTRAINT mcp_contexts_pkey PRIMARY KEY (key);

--
-- Name: members members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_pkey PRIMARY KEY (id);

--
-- Name: oauth_access_tokens oauth_access_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_pkey PRIMARY KEY (id);

--
-- Name: oauth_access_tokens oauth_access_tokens_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_token_key UNIQUE (token);

--
-- Name: oauth_client_assertions oauth_client_assertions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_assertions
    ADD CONSTRAINT oauth_client_assertions_pkey PRIMARY KEY (id);

--
-- Name: oauth_client_resources oauth_client_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_resources
    ADD CONSTRAINT oauth_client_resources_pkey PRIMARY KEY (id);

--
-- Name: oauth_clients oauth_clients_client_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_client_id_key UNIQUE (client_id);

--
-- Name: oauth_clients oauth_clients_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_pkey PRIMARY KEY (id);

--
-- Name: oauth_consents oauth_consents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_consents
    ADD CONSTRAINT oauth_consents_pkey PRIMARY KEY (id);

--
-- Name: oauth_grant_settings oauth_grant_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_grant_settings
    ADD CONSTRAINT oauth_grant_settings_pkey PRIMARY KEY (user_id, client_id, machine_id);

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_pkey PRIMARY KEY (id);

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_token_key UNIQUE (token);

--
-- Name: oauth_resources oauth_resources_identifier_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_resources
    ADD CONSTRAINT oauth_resources_identifier_key UNIQUE (identifier);

--
-- Name: oauth_resources oauth_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_resources
    ADD CONSTRAINT oauth_resources_pkey PRIMARY KEY (id);

--
-- Name: organizations organizations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);

--
-- Name: organizations organizations_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_slug_key UNIQUE (slug);

--
-- Name: passkeys passkeys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.passkeys
    ADD CONSTRAINT passkeys_pkey PRIMARY KEY (id);

--
-- Name: resources resources_key_organization_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resources
    ADD CONSTRAINT resources_key_organization_id_id_key UNIQUE (key, organization_id, id);

--
-- Name: resources resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resources
    ADD CONSTRAINT resources_pkey PRIMARY KEY (key);

--
-- Name: rule_targets rule_targets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_targets
    ADD CONSTRAINT rule_targets_pkey PRIMARY KEY (rule_id, "position");

--
-- Name: rules rules_organization_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rules
    ADD CONSTRAINT rules_organization_id_id_key UNIQUE (organization_id, id);

--
-- Name: rules rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rules
    ADD CONSTRAINT rules_pkey PRIMARY KEY (id);

--
-- Name: rules rules_seq_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rules
    ADD CONSTRAINT rules_seq_key UNIQUE (seq);

--
-- Name: secret_requests secret_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.secret_requests
    ADD CONSTRAINT secret_requests_pkey PRIMARY KEY (id);

--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

--
-- Name: sessions sessions_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_token_key UNIQUE (token);

--
-- Name: skill_imports skill_imports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_imports
    ADD CONSTRAINT skill_imports_pkey PRIMARY KEY (source_key, commit_sha);

--
-- Name: skill_sources skill_sources_key_organization_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_sources
    ADD CONSTRAINT skill_sources_key_organization_id_id_key UNIQUE (key, organization_id, id);

--
-- Name: skill_sources skill_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_sources
    ADD CONSTRAINT skill_sources_pkey PRIMARY KEY (key);

--
-- Name: skill_versions skill_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_versions
    ADD CONSTRAINT skill_versions_pkey PRIMARY KEY (source_key, commit_sha, skill_name);

--
-- Name: team_members team_members_membership_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_membership_key_key UNIQUE (membership_key);

--
-- Name: team_members team_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_pkey PRIMARY KEY (id);

--
-- Name: teams teams_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_pkey PRIMARY KEY (id);

--
-- Name: tool_approvals tool_approvals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_approvals
    ADD CONSTRAINT tool_approvals_pkey PRIMARY KEY (id);

--
-- Name: tool_calls tool_calls_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_calls
    ADD CONSTRAINT tool_calls_pkey PRIMARY KEY (id);

--
-- Name: two_factors two_factors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.two_factors
    ADD CONSTRAINT two_factors_pkey PRIMARY KEY (id);

--
-- Name: upstream_credentials upstream_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_credentials
    ADD CONSTRAINT upstream_credentials_pkey PRIMARY KEY (id);

--
-- Name: upstream_oauth_clients upstream_oauth_clients_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_oauth_clients
    ADD CONSTRAINT upstream_oauth_clients_pkey PRIMARY KEY (user_id, resource_key);

--
-- Name: upstream_oauth_flows upstream_oauth_flows_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_oauth_flows
    ADD CONSTRAINT upstream_oauth_flows_pkey PRIMARY KEY (state);

--
-- Name: upstream_server_secrets upstream_server_secrets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_server_secrets
    ADD CONSTRAINT upstream_server_secrets_pkey PRIMARY KEY (resource_key, method_key);

--
-- Name: used_totp_codes used_totp_codes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.used_totp_codes
    ADD CONSTRAINT used_totp_codes_pkey PRIMARY KEY (user_id, code);

--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

--
-- Name: verifications verifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.verifications
    ADD CONSTRAINT verifications_pkey PRIMARY KEY (id);

--
-- Name: accounts_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX accounts_user_id_idx ON public.accounts USING btree (user_id);

--
-- Name: api_tokens_machine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_tokens_machine ON public.api_tokens USING btree (machine_id);

--
-- Name: api_tokens_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_tokens_user ON public.api_tokens USING btree (user_id) WHERE (revoked_at IS NULL);

--
-- Name: blob_chunks_blob; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX blob_chunks_blob ON public.blob_chunks USING btree (blob_hash, seq) WHERE (blob_hash IS NOT NULL);

--
-- Name: blob_chunks_staging; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX blob_chunks_staging ON public.blob_chunks USING btree (created_at) WHERE (blob_hash IS NULL);

--
-- Name: bundle_items_bundle_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bundle_items_bundle_key ON public.bundle_items USING btree (bundle_key);

--
-- Name: bundle_items_child_bundle_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bundle_items_child_bundle_key ON public.bundle_items USING btree (child_bundle_key);

--
-- Name: bundle_items_resource_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bundle_items_resource_key ON public.bundle_items USING btree (resource_key);

--
-- Name: bundles_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bundles_deleted ON public.bundles USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: bundles_organization_id_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX bundles_organization_id_id ON public.bundles USING btree (organization_id, id) WHERE (deleted_at IS NULL);

--
-- Name: bus_events_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bus_events_created ON public.bus_events USING btree (created_at);

--
-- Name: instruction_versions_resource_key_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX instruction_versions_resource_key_idx ON public.instruction_versions USING btree (resource_key, version DESC);

--
-- Name: invitations_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invitations_email_idx ON public.invitations USING btree (email);

--
-- Name: invitations_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invitations_organization_id_idx ON public.invitations USING btree (organization_id);

--
-- Name: machines_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX machines_deleted ON public.machines USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: machines_organization; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX machines_organization ON public.machines USING btree (organization_id);

--
-- Name: machines_user_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX machines_user_name ON public.machines USING btree (user_id, lower(name)) WHERE (deleted_at IS NULL);

--
-- Name: members_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX members_organization_id_idx ON public.members USING btree (organization_id);

--
-- Name: members_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX members_user_id_idx ON public.members USING btree (user_id);

--
-- Name: oauth_access_tokens_authorization_code_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_authorization_code_id_idx ON public.oauth_access_tokens USING btree (authorization_code_id);

--
-- Name: oauth_access_tokens_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_client_id_idx ON public.oauth_access_tokens USING btree (client_id);

--
-- Name: oauth_access_tokens_refresh_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_refresh_id_idx ON public.oauth_access_tokens USING btree (refresh_id);

--
-- Name: oauth_access_tokens_session_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_session_id_idx ON public.oauth_access_tokens USING btree (session_id);

--
-- Name: oauth_access_tokens_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_user_id_idx ON public.oauth_access_tokens USING btree (user_id);

--
-- Name: oauth_client_resources_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_client_resources_client_id_idx ON public.oauth_client_resources USING btree (client_id);

--
-- Name: oauth_client_resources_client_id_resource_id_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX oauth_client_resources_client_id_resource_id_uidx ON public.oauth_client_resources USING btree (client_id, resource_id);

--
-- Name: oauth_client_resources_resource_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_client_resources_resource_id_idx ON public.oauth_client_resources USING btree (resource_id);

--
-- Name: oauth_clients_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_clients_user_id_idx ON public.oauth_clients USING btree (user_id);

--
-- Name: oauth_consents_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_consents_client_id_idx ON public.oauth_consents USING btree (client_id);

--
-- Name: oauth_consents_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_consents_user_id_idx ON public.oauth_consents USING btree (user_id);

--
-- Name: oauth_grant_settings_machine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_grant_settings_machine ON public.oauth_grant_settings USING btree (machine_id);

--
-- Name: oauth_refresh_tokens_authorization_code_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_authorization_code_id_idx ON public.oauth_refresh_tokens USING btree (authorization_code_id);

--
-- Name: oauth_refresh_tokens_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_client_id_idx ON public.oauth_refresh_tokens USING btree (client_id);

--
-- Name: oauth_refresh_tokens_session_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_session_id_idx ON public.oauth_refresh_tokens USING btree (session_id);

--
-- Name: oauth_refresh_tokens_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_user_id_idx ON public.oauth_refresh_tokens USING btree (user_id);

--
-- Name: passkeys_credential_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX passkeys_credential_id_idx ON public.passkeys USING btree (credential_id);

--
-- Name: passkeys_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX passkeys_user_id_idx ON public.passkeys USING btree (user_id);

--
-- Name: resources_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX resources_deleted ON public.resources USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: resources_organization_id_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX resources_organization_id_id ON public.resources USING btree (organization_id, id) WHERE (deleted_at IS NULL);

--
-- Name: resources_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX resources_owner ON public.resources USING btree (owner_user_id) WHERE (owner_user_id IS NOT NULL);

--
-- Name: resources_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX resources_tags ON public.resources USING gin (tags);

--
-- Name: rule_targets_bundle_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX rule_targets_bundle_key ON public.rule_targets USING btree (bundle_key);

--
-- Name: rule_targets_resource_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX rule_targets_resource_key ON public.rule_targets USING btree (resource_key);

--
-- Name: rules_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX rules_deleted ON public.rules USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: rules_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX rules_expires ON public.rules USING btree (expires_at) WHERE (expires_at IS NOT NULL);

--
-- Name: rules_organization; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX rules_organization ON public.rules USING btree (organization_id, owner) WHERE (user_id IS NULL);

--
-- Name: rules_team; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX rules_team ON public.rules USING btree (team_id) WHERE (team_id IS NOT NULL);

--
-- Name: rules_unique_scope; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX rules_unique_scope ON public.rules USING btree (organization_id, owner, team_id, user_id, md5((conditions)::text), action, mode, expires_at) NULLS NOT DISTINCT WHERE (deleted_at IS NULL);

--
-- Name: rules_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX rules_user ON public.rules USING btree (user_id) WHERE (user_id IS NOT NULL);

--
-- Name: secret_requests_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX secret_requests_expires ON public.secret_requests USING btree (expires_at);

--
-- Name: secret_requests_resource_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX secret_requests_resource_key ON public.secret_requests USING btree (resource_key);

--
-- Name: sessions_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_user_id_idx ON public.sessions USING btree (user_id);

--
-- Name: skill_imports_source_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skill_imports_source_key ON public.skill_imports USING btree (source_key);

--
-- Name: skill_sources_credential; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skill_sources_credential ON public.skill_sources USING btree (credential_id) WHERE (credential_id IS NOT NULL);

--
-- Name: skill_sources_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skill_sources_deleted ON public.skill_sources USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: skill_sources_organization_id_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX skill_sources_organization_id_id ON public.skill_sources USING btree (organization_id, id) WHERE (deleted_at IS NULL);

--
-- Name: skill_sources_tracking; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skill_sources_tracking ON public.skill_sources USING btree (last_checked_at) WHERE (policy <> 'pinned'::text);

--
-- Name: team_members_team_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX team_members_team_id_idx ON public.team_members USING btree (team_id);

--
-- Name: team_members_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX team_members_user_id_idx ON public.team_members USING btree (user_id);

--
-- Name: teams_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX teams_deleted ON public.teams USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: teams_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX teams_organization_id_idx ON public.teams USING btree (organization_id);

--
-- Name: tool_approvals_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tool_approvals_expires ON public.tool_approvals USING btree (expires_at);

--
-- Name: tool_approvals_machine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tool_approvals_machine ON public.tool_approvals USING btree (machine_id);

--
-- Name: tool_approvals_pending_access; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX tool_approvals_pending_access ON public.tool_approvals USING btree (organization_id, user_id, COALESCE(context_key, ''::text), resource_key, connection_name) WHERE ((kind = 'access'::text) AND (status = 'pending'::text));

--
-- Name: tool_approvals_pending_call; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX tool_approvals_pending_call ON public.tool_approvals USING btree (organization_id, user_id, machine_id, COALESCE(resource_key, (0)::bigint), tool, arguments_hash) WHERE ((kind = 'call'::text) AND (status = 'pending'::text));

--
-- Name: tool_approvals_resource_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tool_approvals_resource_key ON public.tool_approvals USING btree (resource_key);

--
-- Name: tool_approvals_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tool_approvals_user ON public.tool_approvals USING btree (user_id, created_at DESC);

--
-- Name: tool_calls_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tool_calls_created ON public.tool_calls USING btree (created_at);

--
-- Name: tool_calls_organization; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tool_calls_organization ON public.tool_calls USING btree (organization_id, created_at DESC);

--
-- Name: tool_calls_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tool_calls_user ON public.tool_calls USING btree (user_id, created_at DESC);

--
-- Name: two_factors_secret_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX two_factors_secret_idx ON public.two_factors USING btree (secret);

--
-- Name: two_factors_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX two_factors_user_id_idx ON public.two_factors USING btree (user_id);

--
-- Name: upstream_credentials_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX upstream_credentials_deleted ON public.upstream_credentials USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: upstream_credentials_organization; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX upstream_credentials_organization ON public.upstream_credentials USING btree (organization_id);

--
-- Name: upstream_credentials_personal; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX upstream_credentials_personal ON public.upstream_credentials USING btree (user_id, organization_id, resource_id, connection_name) WHERE ((owner = 'User'::text) AND (deleted_at IS NULL));

--
-- Name: upstream_credentials_resource_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX upstream_credentials_resource_key ON public.upstream_credentials USING btree (resource_key);

--
-- Name: upstream_oauth_clients_resource_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX upstream_oauth_clients_resource_key ON public.upstream_oauth_clients USING btree (resource_key);

--
-- Name: upstream_oauth_flows_credential; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX upstream_oauth_flows_credential ON public.upstream_oauth_flows USING btree (credential_id);

--
-- Name: upstream_oauth_flows_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX upstream_oauth_flows_expires ON public.upstream_oauth_flows USING btree (expires_at);

--
-- Name: upstream_server_secrets_resource_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX upstream_server_secrets_resource_key ON public.upstream_server_secrets USING btree (resource_key);

--
-- Name: verifications_identifier_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX verifications_identifier_idx ON public.verifications USING btree (identifier);

--
-- Name: accounts accounts_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER accounts_updated_at BEFORE UPDATE ON public.accounts FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: api_tokens api_tokens_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER api_tokens_updated_at BEFORE UPDATE ON public.api_tokens FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: blob_chunks blob_chunks_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER blob_chunks_updated_at BEFORE UPDATE ON public.blob_chunks FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: blobs blobs_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER blobs_updated_at BEFORE UPDATE ON public.blobs FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: bundle_items bundle_items_bundle_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bundle_items_bundle_key BEFORE INSERT ON public.bundle_items FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('bundles', 'bundle_id', 'bundle_key');

--
-- Name: bundle_items bundle_items_child_bundle_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bundle_items_child_bundle_key BEFORE INSERT ON public.bundle_items FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('bundles', 'child_bundle_id', 'child_bundle_key');

--
-- Name: bundle_items bundle_items_config_revision; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bundle_items_config_revision AFTER INSERT OR DELETE OR UPDATE ON public.bundle_items FOR EACH ROW EXECUTE FUNCTION public.bump_config_revision();

--
-- Name: bundle_items bundle_items_resource_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bundle_items_resource_key BEFORE INSERT ON public.bundle_items FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('resources', 'resource_id', 'resource_key');

--
-- Name: bundles bundles_config_revision; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bundles_config_revision AFTER INSERT OR DELETE OR UPDATE ON public.bundles FOR EACH ROW EXECUTE FUNCTION public.bump_config_revision();

--
-- Name: bundles bundles_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bundles_updated_at BEFORE UPDATE ON public.bundles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: config_revisions config_revisions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER config_revisions_updated_at BEFORE UPDATE ON public.config_revisions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: invitations invitations_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER invitations_updated_at BEFORE UPDATE ON public.invitations FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: machines machines_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER machines_updated_at BEFORE UPDATE ON public.machines FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: mcp_contexts mcp_contexts_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER mcp_contexts_updated_at BEFORE UPDATE ON public.mcp_contexts FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: members members_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER members_updated_at BEFORE UPDATE ON public.members FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: oauth_access_tokens oauth_access_tokens_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER oauth_access_tokens_updated_at BEFORE UPDATE ON public.oauth_access_tokens FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: oauth_clients oauth_clients_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER oauth_clients_updated_at BEFORE UPDATE ON public.oauth_clients FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: oauth_consents oauth_consents_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER oauth_consents_updated_at BEFORE UPDATE ON public.oauth_consents FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: oauth_grant_settings oauth_grant_settings_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER oauth_grant_settings_updated_at BEFORE UPDATE ON public.oauth_grant_settings FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER oauth_refresh_tokens_updated_at BEFORE UPDATE ON public.oauth_refresh_tokens FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: oauth_resources oauth_resources_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER oauth_resources_updated_at BEFORE UPDATE ON public.oauth_resources FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: organizations organizations_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER organizations_updated_at BEFORE UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: passkeys passkeys_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER passkeys_updated_at BEFORE UPDATE ON public.passkeys FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: resources resources_config_revision; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER resources_config_revision AFTER INSERT OR DELETE OR UPDATE ON public.resources FOR EACH ROW EXECUTE FUNCTION public.bump_config_revision();

--
-- Name: resources resources_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER resources_updated_at BEFORE UPDATE ON public.resources FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: rule_targets rule_targets_bundle_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER rule_targets_bundle_key BEFORE INSERT ON public.rule_targets FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('bundles', 'bundle_id', 'bundle_key');

--
-- Name: rule_targets rule_targets_config_revision; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER rule_targets_config_revision AFTER INSERT OR DELETE OR UPDATE ON public.rule_targets FOR EACH ROW EXECUTE FUNCTION public.bump_config_revision();

--
-- Name: rule_targets rule_targets_resource_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER rule_targets_resource_key BEFORE INSERT ON public.rule_targets FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('resources', 'resource_id', 'resource_key');

--
-- Name: rules rules_config_revision; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER rules_config_revision AFTER INSERT OR DELETE OR UPDATE ON public.rules FOR EACH ROW EXECUTE FUNCTION public.bump_config_revision();

--
-- Name: rules rules_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER rules_updated_at BEFORE UPDATE ON public.rules FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: secret_requests secret_requests_resource_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER secret_requests_resource_key BEFORE INSERT ON public.secret_requests FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('resources', 'resource_id', 'resource_key');

--
-- Name: secret_requests secret_requests_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER secret_requests_updated_at BEFORE UPDATE ON public.secret_requests FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: sessions sessions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER sessions_updated_at BEFORE UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: skill_imports skill_imports_source_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER skill_imports_source_key BEFORE INSERT ON public.skill_imports FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('skill_sources', 'source_id', 'source_key');

--
-- Name: skill_sources skill_sources_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER skill_sources_updated_at BEFORE UPDATE ON public.skill_sources FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: skill_versions skill_versions_source_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER skill_versions_source_key BEFORE INSERT ON public.skill_versions FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('skill_sources', 'source_id', 'source_key');

--
-- Name: teams teams_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER teams_updated_at BEFORE UPDATE ON public.teams FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: tool_approvals tool_approvals_resource_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tool_approvals_resource_key BEFORE INSERT ON public.tool_approvals FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('resources', 'resource_id', 'resource_key');

--
-- Name: tool_approvals tool_approvals_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tool_approvals_updated_at BEFORE UPDATE ON public.tool_approvals FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: two_factors two_factors_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER two_factors_updated_at BEFORE UPDATE ON public.two_factors FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: upstream_credentials upstream_credentials_resource_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER upstream_credentials_resource_key BEFORE INSERT ON public.upstream_credentials FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('resources', 'resource_id', 'resource_key');

--
-- Name: upstream_credentials upstream_credentials_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER upstream_credentials_updated_at BEFORE UPDATE ON public.upstream_credentials FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: upstream_oauth_clients upstream_oauth_clients_resource_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER upstream_oauth_clients_resource_key BEFORE INSERT ON public.upstream_oauth_clients FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('resources', 'resource_id', 'resource_key');

--
-- Name: upstream_oauth_clients upstream_oauth_clients_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER upstream_oauth_clients_updated_at BEFORE UPDATE ON public.upstream_oauth_clients FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: upstream_server_secrets upstream_server_secrets_resource_key; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER upstream_server_secrets_resource_key BEFORE INSERT ON public.upstream_server_secrets FOR EACH ROW EXECUTE FUNCTION public.fill_parent_key('resources', 'resource_id', 'resource_key');

--
-- Name: upstream_server_secrets upstream_server_secrets_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER upstream_server_secrets_updated_at BEFORE UPDATE ON public.upstream_server_secrets FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: users users_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER users_updated_at BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: verifications verifications_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER verifications_updated_at BEFORE UPDATE ON public.verifications FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: accounts accounts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: api_tokens api_tokens_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id);

--
-- Name: api_tokens api_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: blob_chunks blob_chunks_blob_hash_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.blob_chunks
    ADD CONSTRAINT blob_chunks_blob_hash_fkey FOREIGN KEY (blob_hash) REFERENCES public.blobs(hash);

--
-- Name: bundle_items bundle_items_bundle_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_items
    ADD CONSTRAINT bundle_items_bundle_key_fkey FOREIGN KEY (bundle_key, organization_id, bundle_id) REFERENCES public.bundles(key, organization_id, id);

--
-- Name: bundle_items bundle_items_child_bundle_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_items
    ADD CONSTRAINT bundle_items_child_bundle_key_fkey FOREIGN KEY (child_bundle_key, organization_id, child_bundle_id) REFERENCES public.bundles(key, organization_id, id);

--
-- Name: bundle_items bundle_items_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_items
    ADD CONSTRAINT bundle_items_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id) REFERENCES public.resources(key, organization_id, id);

--
-- Name: bundles bundles_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundles
    ADD CONSTRAINT bundles_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: config_revisions config_revisions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.config_revisions
    ADD CONSTRAINT config_revisions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: instruction_versions instruction_versions_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.instruction_versions
    ADD CONSTRAINT instruction_versions_resource_key_fkey FOREIGN KEY (resource_key) REFERENCES public.resources(key) ON DELETE CASCADE;

--
-- Name: invitations invitations_inviter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_inviter_id_fkey FOREIGN KEY (inviter_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: invitations invitations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: machines machines_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machines
    ADD CONSTRAINT machines_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: machines machines_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machines
    ADD CONSTRAINT machines_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: mcp_contexts mcp_contexts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mcp_contexts
    ADD CONSTRAINT mcp_contexts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: members members_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: members members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: oauth_access_tokens oauth_access_tokens_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_access_tokens oauth_access_tokens_refresh_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_refresh_id_fkey FOREIGN KEY (refresh_id) REFERENCES public.oauth_refresh_tokens(id) ON DELETE CASCADE;

--
-- Name: oauth_access_tokens oauth_access_tokens_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;

--
-- Name: oauth_access_tokens oauth_access_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: oauth_client_resources oauth_client_resources_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_resources
    ADD CONSTRAINT oauth_client_resources_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_client_resources oauth_client_resources_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_resources
    ADD CONSTRAINT oauth_client_resources_resource_id_fkey FOREIGN KEY (resource_id) REFERENCES public.oauth_resources(identifier) ON DELETE CASCADE;

--
-- Name: oauth_clients oauth_clients_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: oauth_consents oauth_consents_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_consents
    ADD CONSTRAINT oauth_consents_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_consents oauth_consents_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_consents
    ADD CONSTRAINT oauth_consents_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: oauth_grant_settings oauth_grant_settings_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_grant_settings
    ADD CONSTRAINT oauth_grant_settings_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id);

--
-- Name: oauth_grant_settings oauth_grant_settings_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_grant_settings
    ADD CONSTRAINT oauth_grant_settings_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: passkeys passkeys_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.passkeys
    ADD CONSTRAINT passkeys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: resources resources_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resources
    ADD CONSTRAINT resources_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: resources resources_owner_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resources
    ADD CONSTRAINT resources_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(id);

--
-- Name: rule_targets rule_targets_bundle_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_targets
    ADD CONSTRAINT rule_targets_bundle_key_fkey FOREIGN KEY (bundle_key, organization_id, bundle_id) REFERENCES public.bundles(key, organization_id, id);

--
-- Name: rule_targets rule_targets_organization_id_rule_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_targets
    ADD CONSTRAINT rule_targets_organization_id_rule_id_fkey FOREIGN KEY (organization_id, rule_id) REFERENCES public.rules(organization_id, id);

--
-- Name: rule_targets rule_targets_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_targets
    ADD CONSTRAINT rule_targets_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id) REFERENCES public.resources(key, organization_id, id);

--
-- Name: rules rules_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rules
    ADD CONSTRAINT rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: rules rules_team_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rules
    ADD CONSTRAINT rules_team_id_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id);

--
-- Name: rules rules_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rules
    ADD CONSTRAINT rules_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: secret_requests secret_requests_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.secret_requests
    ADD CONSTRAINT secret_requests_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id) REFERENCES public.resources(key, organization_id, id);

--
-- Name: secret_requests secret_requests_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.secret_requests
    ADD CONSTRAINT secret_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: sessions sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: skill_imports skill_imports_source_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_imports
    ADD CONSTRAINT skill_imports_source_key_fkey FOREIGN KEY (source_key, organization_id, source_id) REFERENCES public.skill_sources(key, organization_id, id);

--
-- Name: skill_sources skill_sources_credential_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_sources
    ADD CONSTRAINT skill_sources_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES public.upstream_credentials(id);

--
-- Name: skill_sources skill_sources_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_sources
    ADD CONSTRAINT skill_sources_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: skill_sources skill_sources_owner_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_sources
    ADD CONSTRAINT skill_sources_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(id);

--
-- Name: skill_versions skill_versions_source_key_commit_sha_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_versions
    ADD CONSTRAINT skill_versions_source_key_commit_sha_fkey FOREIGN KEY (source_key, commit_sha) REFERENCES public.skill_imports(source_key, commit_sha);

--
-- Name: team_members team_members_team_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_team_id_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id) ON DELETE CASCADE;

--
-- Name: team_members team_members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: teams teams_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: tool_approvals tool_approvals_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_approvals
    ADD CONSTRAINT tool_approvals_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id);

--
-- Name: tool_approvals tool_approvals_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_approvals
    ADD CONSTRAINT tool_approvals_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: tool_approvals tool_approvals_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_approvals
    ADD CONSTRAINT tool_approvals_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id) REFERENCES public.resources(key, organization_id, id);

--
-- Name: tool_approvals tool_approvals_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_approvals
    ADD CONSTRAINT tool_approvals_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: tool_calls tool_calls_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_calls
    ADD CONSTRAINT tool_calls_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: tool_calls tool_calls_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_calls
    ADD CONSTRAINT tool_calls_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: two_factors two_factors_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.two_factors
    ADD CONSTRAINT two_factors_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: upstream_credentials upstream_credentials_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_credentials
    ADD CONSTRAINT upstream_credentials_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: upstream_credentials upstream_credentials_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_credentials
    ADD CONSTRAINT upstream_credentials_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id) REFERENCES public.resources(key, organization_id, id);

--
-- Name: upstream_credentials upstream_credentials_team_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_credentials
    ADD CONSTRAINT upstream_credentials_team_id_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id);

--
-- Name: upstream_credentials upstream_credentials_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_credentials
    ADD CONSTRAINT upstream_credentials_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: upstream_oauth_clients upstream_oauth_clients_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_oauth_clients
    ADD CONSTRAINT upstream_oauth_clients_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id) REFERENCES public.resources(key, organization_id, id);

--
-- Name: upstream_oauth_clients upstream_oauth_clients_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_oauth_clients
    ADD CONSTRAINT upstream_oauth_clients_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: upstream_oauth_flows upstream_oauth_flows_credential_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_oauth_flows
    ADD CONSTRAINT upstream_oauth_flows_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES public.upstream_credentials(id);

--
-- Name: upstream_oauth_flows upstream_oauth_flows_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_oauth_flows
    ADD CONSTRAINT upstream_oauth_flows_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: upstream_server_secrets upstream_server_secrets_resource_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.upstream_server_secrets
    ADD CONSTRAINT upstream_server_secrets_resource_key_fkey FOREIGN KEY (resource_key, organization_id, resource_id) REFERENCES public.resources(key, organization_id, id);

--
-- Name: used_totp_codes used_totp_codes_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.used_totp_codes
    ADD CONSTRAINT used_totp_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- PostgreSQL database dump complete
--

INSERT INTO public.effect_sql_migrations (migration_id, name) VALUES
  (1, 'Baseline'),
  (2, 'RenameToAgxHub'),
  (3, 'SnakeCaseAuthTables'),
  (4, 'UpdatedAt'),
  (5, 'SoftDelete'),
  (6, 'OAuthClientGrants'),
  (7, 'ConnectionPositions'),
  (8, 'InstructionVersions'),
  (9, 'ToolCallAgents');
