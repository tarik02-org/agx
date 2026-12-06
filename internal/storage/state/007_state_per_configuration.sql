-- +goose Up
-- Each configuration has its own state database (ADR 0037). One shared by several keeps the rows
-- of the configuration that adopted it alone (storage.AdoptShared).
CREATE TABLE daemon (id INTEGER PRIMARY KEY CHECK(id = 1), port INTEGER NOT NULL);
INSERT INTO daemon(id, port) SELECT 1, port FROM daemon_state LIMIT 1;

CREATE TABLE revoked_launches (launch TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL);
INSERT INTO revoked_launches(launch, revoked_at)
SELECT launch, max(revoked_at) FROM revocations GROUP BY launch;
DROP TABLE revocations;
DROP TABLE daemon_state;
ALTER TABLE revoked_launches RENAME TO revocations;

CREATE TABLE attachments (
    launch TEXT NOT NULL,
    mcp TEXT NOT NULL,
    -- The server and secret definitions and environment inputs, sealed under the launch grant's
    -- hash: ad-hoc definitions may carry literal credentials.
    sealed TEXT NOT NULL,
    PRIMARY KEY(launch, mcp)
);
INSERT OR REPLACE INTO attachments(launch, mcp, sealed) SELECT launch, mcp, sealed FROM launch_attachments;
DROP TABLE launch_attachments;
ALTER TABLE attachments RENAME TO launch_attachments;

PRAGMA user_version = 7;
