-- +goose Up
-- Daemons of several configurations shared a state database before each state directory was
-- bound to one. Rows of other configurations go; the bound one's are kept.
DELETE FROM configurations WHERE root IS NOT (SELECT path FROM root_configuration);

CREATE TABLE daemon (id INTEGER PRIMARY KEY CHECK(id = 1), port INTEGER NOT NULL);
INSERT INTO daemon(id, port)
SELECT 1, port FROM daemon_state WHERE configuration = (SELECT path FROM root_configuration);

CREATE TABLE launch_revocations (launch TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL);
INSERT INTO launch_revocations(launch, revoked_at)
SELECT launch, revoked_at FROM revocations WHERE configuration = (SELECT path FROM root_configuration);
DROP TABLE revocations;
DROP TABLE daemon_state;
ALTER TABLE launch_revocations RENAME TO revocations;
ALTER TABLE daemon RENAME TO daemon_state;

CREATE TABLE attachments (
    launch TEXT NOT NULL,
    mcp TEXT NOT NULL,
    -- The server and secret definitions and environment inputs, sealed under the launch grant's
    -- hash: ad-hoc definitions may carry literal credentials.
    sealed TEXT NOT NULL,
    PRIMARY KEY(launch, mcp)
);
INSERT INTO attachments(launch, mcp, sealed)
SELECT launch, mcp, sealed FROM launch_attachments WHERE configuration = (SELECT path FROM root_configuration);
DROP TABLE launch_attachments;
ALTER TABLE attachments RENAME TO launch_attachments;

PRAGMA user_version = 8;
