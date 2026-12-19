-- name: ListLocalScopes :many
SELECT * FROM local_scopes ORDER BY position;

-- name: InsertLocalScope :exec
INSERT INTO local_scopes(position, directory) VALUES (?, ?);

-- name: ListLocalDefinitions :many
SELECT * FROM local_definitions ORDER BY key;

-- name: InsertLocalDefinition :exec
INSERT INTO local_definitions(key, kind, name, parent, scope, override) VALUES (?, ?, ?, ?, ?, ?);

-- name: ListLocalSkills :many
SELECT * FROM local_skills ORDER BY key;

-- name: InsertLocalSkill :exec
INSERT INTO local_skills(key, path, git, ref, hash, native_name, description, content, frontmatter) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListLocalInstructions :many
SELECT * FROM local_instructions ORDER BY key;

-- name: InsertLocalInstruction :exec
INSERT INTO local_instructions(key, path, git, ref, hash, text, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?);

-- name: ListLocalPackages :many
SELECT * FROM local_packages ORDER BY key;

-- name: InsertLocalPackage :exec
INSERT INTO local_packages(key, path, git, ref, hash, subdir) VALUES (?, ?, ?, ?, ?, ?);

-- name: ListLocalHarnesses :many
SELECT * FROM local_harnesses ORDER BY key;

-- name: InsertLocalHarness :exec
INSERT INTO local_harnesses(key, base, executable, hidden, settings, display_name, enabled, mcp_skills)
VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListLocalMCPs :many
SELECT * FROM local_mcp ORDER BY key;

-- name: InsertLocalMCP :exec
INSERT INTO local_mcp(key, url, cwd, description, load, share_type, share_idle, skills, instructions, instructions_order, system_prompts, context_cwd, context_git_remote, context_launch, context_harness, context_tags, auth_kind, auth_value, inline_secret) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListLocalSecrets :many
SELECT * FROM local_secrets ORDER BY key;

-- name: InsertLocalSecret :exec
INSERT INTO local_secrets(key, secret_kind, file, age_key_kind, age_key_value, issuer, client_id, resource) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListLocalSkillFiles :many
SELECT * FROM local_skill_files ORDER BY key,name;

-- name: InsertLocalSkillFile :exec
INSERT INTO local_skill_files(key, name, content, path, executable) VALUES (?, ?, ?, ?, ?);

-- name: ListLocalCommands :many
SELECT * FROM local_commands ORDER BY key,position;

-- name: InsertLocalCommand :exec
INSERT INTO local_commands(key, position, value) VALUES (?, ?, ?);

-- name: ListLocalEnvironments :many
SELECT * FROM local_environment ORDER BY key,name;

-- name: InsertLocalEnvironment :exec
INSERT INTO local_environment(key, name, value_kind, value) VALUES (?, ?, ?, ?);

-- name: ListLocalHeaders :many
SELECT * FROM local_headers ORDER BY key,name;

-- name: InsertLocalHeader :exec
INSERT INTO local_headers(key, name, value_kind, value) VALUES (?, ?, ?, ?);

-- name: ListLocalArgGroups :many
SELECT * FROM local_arg_groups ORDER BY key,position;

-- name: InsertLocalArgGroup :exec
INSERT INTO local_arg_groups(key, position) VALUES (?, ?);

-- name: ListLocalArguments :many
SELECT * FROM local_arguments ORDER BY key,group_position,position;

-- name: InsertLocalArgument :exec
INSERT INTO local_arguments(key, group_position, position, value_kind, value) VALUES (?, ?, ?, ?, ?);

-- name: ListLocalArgumentModes :many
SELECT * FROM local_argument_modes ORDER BY key,group_position,position;

-- name: InsertLocalArgumentMode :exec
INSERT INTO local_argument_modes(key, group_position, position, mode) VALUES (?, ?, ?, ?);

-- name: ListLocalSecretKeys :many
SELECT * FROM local_secret_keys ORDER BY key,position;

-- name: InsertLocalSecretKey :exec
INSERT INTO local_secret_keys(key, position, value) VALUES (?, ?, ?);

-- name: ListLocalSecretScopes :many
SELECT * FROM local_secret_scopes ORDER BY key,position;

-- name: InsertLocalSecretScope :exec
INSERT INTO local_secret_scopes(key, position, value) VALUES (?, ?, ?);

-- name: ListLocalScopeHarnesses :many
SELECT * FROM local_scope_harnesses ORDER BY scope_position,position;

-- name: InsertLocalScopeHarness :exec
INSERT INTO local_scope_harnesses(scope_position, position, name) VALUES (?, ?, ?);

-- name: ListLocalScopeTags :many
SELECT * FROM local_scope_tags ORDER BY scope_position,position;

-- name: InsertLocalScopeTag :exec
INSERT INTO local_scope_tags(scope_position, position, tag) VALUES (?, ?, ?);

-- name: ListLocalDefinitionItems :many
SELECT * FROM local_definition_items ORDER BY key,action,kind,position;

-- name: InsertLocalDefinitionItem :exec
INSERT INTO local_definition_items(key, action, kind, position, reference, inline_key) VALUES (?, ?, ?, ?, ?, ?);

-- name: ListLocalScopeItems :many
SELECT * FROM local_scope_items ORDER BY scope_position,action,kind,position;

-- name: InsertLocalScopeItem :exec
INSERT INTO local_scope_items(scope_position, action, kind, position, reference, inline_key) VALUES (?, ?, ?, ?, ?, ?);

-- name: ListLocalPackageLocks :many
SELECT * FROM local_package_locks ORDER BY id;

-- name: InsertLocalPackageLock :exec
INSERT INTO local_package_locks(id, path, git, ref, source_hash, subdir, revision, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListLocalPackageDependencies :many
SELECT * FROM local_package_dependencies ORDER BY package,position;

-- name: InsertLocalPackageDependency :exec
INSERT INTO local_package_dependencies(package, position, dependency) VALUES (?, ?, ?);

-- name: DeleteLocalDefinition :exec
DELETE FROM local_definitions WHERE key = ?;
-- name: DeleteLocalScope :exec
DELETE FROM local_scopes WHERE position = ?;
-- name: DeleteLocalPackageLock :exec
DELETE FROM local_package_locks WHERE id = ?;
-- name: ResetSecrets :exec
DELETE FROM secrets;
-- name: GetConfigRevision :one
SELECT revision FROM local_configuration WHERE id = 1;
-- name: EnsureConfigRevision :exec
INSERT INTO local_configuration(id, revision) VALUES (1, 0) ON CONFLICT DO NOTHING;
-- name: AdvanceConfigRevision :one
UPDATE local_configuration SET revision = revision + 1 WHERE id = 1 AND revision = ? RETURNING revision;
