-- +goose Up
-- The baseline: the schemas of agx 0.2 squashed. A database of that history is refused (storage.Open).
CREATE TABLE secrets (key TEXT PRIMARY KEY, ciphertext TEXT NOT NULL);

-- The root configuration a state directory belongs to; its daemon is the only one using it.
CREATE TABLE root_configuration (id INTEGER PRIMARY KEY CHECK(id = 1), path TEXT NOT NULL);

CREATE TABLE launches (
    id TEXT PRIMARY KEY,
    harness TEXT NOT NULL,
    builtin TEXT NOT NULL,
    store TEXT NOT NULL,
    directory TEXT NOT NULL,
    started INTEGER NOT NULL,
    finished INTEGER,
    exact BOOLEAN NOT NULL,
    UNIQUE(id, builtin, store)
);
CREATE INDEX launches_matching ON launches(builtin, store, directory, started DESC);

CREATE TABLE launch_sessions (
    builtin TEXT NOT NULL,
    store TEXT NOT NULL,
    session TEXT NOT NULL,
    launch TEXT NOT NULL,
    PRIMARY KEY(builtin, store, session),
    FOREIGN KEY(launch, builtin, store) REFERENCES launches(id, builtin, store) ON DELETE CASCADE
);
CREATE INDEX launch_sessions_launch ON launch_sessions(launch, session);
CREATE INDEX launch_sessions_session ON launch_sessions(session);

CREATE TABLE daemon_state (id INTEGER PRIMARY KEY CHECK(id = 1), port INTEGER NOT NULL);

CREATE TABLE revocations (launch TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL);

CREATE TABLE launch_attachments (
    launch TEXT NOT NULL,
    mcp TEXT NOT NULL,
    -- The server and secret definitions and environment inputs, sealed under the launch grant's
    -- hash: ad-hoc definitions may carry literal credentials.
    sealed TEXT NOT NULL,
    PRIMARY KEY(launch, mcp)
);

-- Local configuration: its revision, then its definitions, scope rules and package locks.
CREATE TABLE local_configuration (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL);

CREATE TABLE local_scopes (
    position INTEGER PRIMARY KEY,
    directory TEXT NOT NULL
);

CREATE TABLE local_definitions (
    key TEXT NOT NULL PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('skills','instructions','mcp','secrets','bundles','packages','harnesses')),
    name TEXT NOT NULL,
    parent TEXT REFERENCES local_definitions(key) ON DELETE CASCADE,
    scope INTEGER REFERENCES local_scopes(position) ON DELETE CASCADE,
    override BOOLEAN NOT NULL,
    CHECK(parent IS NULL OR scope IS NULL)
);
CREATE UNIQUE INDEX local_definition_names ON local_definitions(kind, name) WHERE parent IS NULL AND scope IS NULL;

CREATE TABLE local_skills (
    key TEXT NOT NULL PRIMARY KEY REFERENCES local_definitions(key) ON DELETE CASCADE,
    path TEXT,
    git TEXT,
    ref TEXT NOT NULL,
    hash TEXT NOT NULL,
    native_name TEXT NOT NULL,
    description TEXT NOT NULL,
    content TEXT,
    frontmatter TEXT CHECK(frontmatter IS NULL OR json_valid(frontmatter))
);

CREATE TABLE local_instructions (
    key TEXT NOT NULL PRIMARY KEY REFERENCES local_definitions(key) ON DELETE CASCADE,
    path TEXT,
    git TEXT,
    ref TEXT NOT NULL,
    hash TEXT NOT NULL,
    text TEXT,
    sort_order INTEGER NOT NULL
);

CREATE TABLE local_packages (
    key TEXT NOT NULL PRIMARY KEY REFERENCES local_definitions(key) ON DELETE CASCADE,
    path TEXT,
    git TEXT,
    ref TEXT NOT NULL,
    hash TEXT NOT NULL,
    subdir TEXT NOT NULL
);

CREATE TABLE local_harnesses (
    key TEXT NOT NULL PRIMARY KEY REFERENCES local_definitions(key) ON DELETE CASCADE,
    base TEXT NOT NULL,
    executable TEXT NOT NULL,
    hidden BOOLEAN,
    settings TEXT CHECK(settings IS NULL OR json_valid(settings)),
    display_name TEXT NOT NULL,
    enabled BOOLEAN,
    mcp_skills TEXT NOT NULL
);

CREATE TABLE local_mcp (
    key TEXT NOT NULL PRIMARY KEY REFERENCES local_definitions(key) ON DELETE CASCADE,
    url TEXT NOT NULL,
    cwd TEXT NOT NULL,
    description TEXT NOT NULL,
    load TEXT NOT NULL,
    share_type TEXT NOT NULL,
    share_idle TEXT,
    skills BOOLEAN NOT NULL,
    instructions BOOLEAN NOT NULL,
    instructions_order INTEGER NOT NULL,
    context_cwd BOOLEAN NOT NULL,
    context_git_remote BOOLEAN NOT NULL,
    context_launch BOOLEAN NOT NULL,
    context_harness BOOLEAN NOT NULL,
    context_tags BOOLEAN NOT NULL,
    auth_kind TEXT NOT NULL,
    auth_value TEXT NOT NULL,
    inline_secret TEXT REFERENCES local_definitions(key),
    CHECK(auth_kind IN ('default','none','literal','env','file','secret','inline')),
    CHECK((auth_kind = 'inline') = (inline_secret IS NOT NULL))
);

CREATE TABLE local_secrets (
    key TEXT NOT NULL PRIMARY KEY REFERENCES local_definitions(key) ON DELETE CASCADE,
    secret_kind TEXT NOT NULL,
    file TEXT,
    age_key_kind TEXT NOT NULL,
    age_key_value TEXT NOT NULL,
    issuer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    resource TEXT NOT NULL
);

CREATE TABLE local_skill_files (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    name TEXT NOT NULL,
    content TEXT NOT NULL,
    path TEXT NOT NULL,
    executable BOOLEAN NOT NULL,
    PRIMARY KEY(key, name)
);

CREATE TABLE local_commands (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(key, position)
);

CREATE TABLE local_environment (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    name TEXT NOT NULL,
    value_kind TEXT NOT NULL CHECK(value_kind IN ('literal','env','file','secret')),
    value TEXT NOT NULL,
    PRIMARY KEY(key, name)
);

CREATE TABLE local_headers (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    name TEXT NOT NULL,
    value_kind TEXT NOT NULL CHECK(value_kind IN ('literal','env','file','secret')),
    value TEXT NOT NULL,
    PRIMARY KEY(key, name)
);

CREATE TABLE local_arg_groups (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY(key, position)
);

CREATE TABLE local_arguments (
    key TEXT NOT NULL,
    group_position INTEGER NOT NULL,
    position INTEGER NOT NULL,
    value_kind TEXT NOT NULL CHECK(value_kind IN ('literal','env','file','secret')),
    value TEXT NOT NULL,
    PRIMARY KEY(key, group_position, position),
    FOREIGN KEY(key, group_position) REFERENCES local_arg_groups(key, position) ON DELETE CASCADE
);

CREATE TABLE local_argument_modes (
    key TEXT NOT NULL,
    group_position INTEGER NOT NULL,
    position INTEGER NOT NULL,
    mode TEXT NOT NULL,
    PRIMARY KEY(key, group_position, position),
    FOREIGN KEY(key, group_position) REFERENCES local_arg_groups(key, position) ON DELETE CASCADE
);

CREATE TABLE local_secret_keys (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(key, position)
);

CREATE TABLE local_secret_scopes (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(key, position)
);

CREATE TABLE local_scope_harnesses (
    scope_position INTEGER NOT NULL REFERENCES local_scopes(position) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY(scope_position, position)
);

CREATE TABLE local_scope_tags (
    scope_position INTEGER NOT NULL REFERENCES local_scopes(position) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY(scope_position, position)
);

CREATE TABLE local_definition_items (
    key TEXT NOT NULL REFERENCES local_definitions(key) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK(action IN ('add','remove')),
    kind TEXT NOT NULL CHECK(kind IN ('skills','instructions','mcp','bundles')),
    position INTEGER NOT NULL,
    reference TEXT,
    inline_key TEXT REFERENCES local_definitions(key),
    PRIMARY KEY(key, action, kind, position),
    CHECK((reference IS NULL) <> (inline_key IS NULL))
);

CREATE TABLE local_scope_items (
    scope_position INTEGER NOT NULL REFERENCES local_scopes(position) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK(action IN ('add','remove')),
    kind TEXT NOT NULL CHECK(kind IN ('skills','instructions','mcp','bundles')),
    position INTEGER NOT NULL,
    reference TEXT,
    inline_key TEXT REFERENCES local_definitions(key),
    PRIMARY KEY(scope_position, action, kind, position),
    CHECK((reference IS NULL) <> (inline_key IS NULL))
);

CREATE TABLE local_package_locks (
    id TEXT NOT NULL PRIMARY KEY,
    path TEXT NOT NULL,
    git TEXT NOT NULL,
    ref TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    subdir TEXT NOT NULL,
    revision TEXT NOT NULL,
    hash TEXT NOT NULL
);

CREATE TABLE local_package_dependencies (
    package TEXT NOT NULL REFERENCES local_package_locks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    dependency TEXT NOT NULL,
    PRIMARY KEY(package, position)
);

PRAGMA user_version = 1;
