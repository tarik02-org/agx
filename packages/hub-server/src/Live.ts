/**
 * The rows agx hub works with: those of the soft-deleted tables (`resources`, `bundles`, `rules`, `skill_sources`,
 * `teams`, `machines`, `upstream_credentials`) not deleted, and the rows of the tables referencing them whose parent is
 * not deleted, as subqueries to select from in place of the tables (`FROM ${sql.literal(Live.resources)} r`).
 *
 * Every read of these tables goes through them (`LiveReads.test.ts` holds the code to it), so whatever serves, lists,
 * explains, authenticates or resolves a reference treats a deleted row, and what hangs off it, as absent. A child names
 * its parent's row by key (`resource_key`, `bundle_key`, `source_key`), not by its ID, which a row created later may
 * have taken. Only the cleanup worker reads the tables themselves, to remove deleted rows for good.
 *
 * Changes address rows not deleted: an `UPDATE` of a soft-deleted table says `deleted_at IS NULL`, and deleting one
 * sets `deleted_at` to `now()`. Everything one change deletes shares that time (the transaction's), which is what
 * restoring it would look for.
 */

const live = (table: string) => `(SELECT * FROM ${table} WHERE deleted_at IS NULL)`;

const liveKeys = (table: string) => `(SELECT key FROM ${table} WHERE deleted_at IS NULL)`;
const liveIds = (table: string) => `(SELECT id FROM ${table} WHERE deleted_at IS NULL)`;

export const resources = live("resources");
export const bundles = live("bundles");
export const skillSources = live("skill_sources");
export const machines = live("machines");
export const teams = live("teams");

/** Rules not deleted, of no team or a team not deleted. */
export const rules = `(
  SELECT * FROM rules
  WHERE deleted_at IS NULL AND (team_id IS NULL OR team_id IN ${liveIds("teams")})
)`;

/** Credentials not deleted, of no server or one not deleted, and of no team or one not deleted. */
export const credentials = `(
  SELECT * FROM upstream_credentials
  WHERE deleted_at IS NULL
    AND (resource_key IS NULL OR resource_key IN ${liveKeys("resources")})
    AND (team_id IS NULL OR team_id IN ${liveIds("teams")})
)`;

/** Rule targets naming a tag, or a resource or bundle not deleted; the rule's own state is the reader's to check. */
export const ruleTargets = `(
  SELECT * FROM rule_targets
  WHERE (resource_key IS NULL OR resource_key IN ${liveKeys("resources")})
    AND (bundle_key IS NULL OR bundle_key IN ${liveKeys("bundles")})
)`;

/** Items of bundles not deleted, naming a tag, or a resource or bundle not deleted. */
export const bundleItems = `(
  SELECT * FROM bundle_items
  WHERE bundle_key IN ${liveKeys("bundles")}
    AND (resource_key IS NULL OR resource_key IN ${liveKeys("resources")})
    AND (child_bundle_key IS NULL OR child_bundle_key IN ${liveKeys("bundles")})
)`;

export const skillImports = `(SELECT * FROM skill_imports WHERE source_key IN ${liveKeys("skill_sources")})`;
export const skillVersions = `(SELECT * FROM skill_versions WHERE source_key IN ${liveKeys("skill_sources")})`;

export const serverSecrets = `(
  SELECT * FROM upstream_server_secrets WHERE resource_key IN ${liveKeys("resources")}
)`;
export const upstreamOAuthClients = `(
  SELECT * FROM upstream_oauth_clients WHERE resource_key IN ${liveKeys("resources")}
)`;
export const secretRequests = `(SELECT * FROM secret_requests WHERE resource_key IN ${liveKeys("resources")})`;
export const instructionVersions = `(SELECT * FROM instruction_versions WHERE resource_key IN ${liveKeys("resources")})`;

/** API tokens of machines not deleted, revoked ones included. */
export const apiTokens = `(SELECT * FROM api_tokens WHERE machine_id IN ${liveIds("machines")})`;
export const grantSettings = `(SELECT * FROM oauth_grant_settings WHERE machine_id IN ${liveIds("machines")})`;

/** Approvals on machines not deleted, of agx hub's own tools or a server not deleted. */
export const approvals = `(
  SELECT * FROM tool_approvals
  WHERE machine_id IN ${liveIds("machines")}
    AND (resource_key IS NULL OR resource_key IN ${liveKeys("resources")})
)`;

export const teamMembers = `(SELECT * FROM team_members WHERE team_id IN ${liveIds("teams")})`;
