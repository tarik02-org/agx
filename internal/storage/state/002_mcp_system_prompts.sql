-- +goose Up
-- Whether launches apply the system prompt edits a local HTTP MCP server serves.
ALTER TABLE local_mcp ADD COLUMN system_prompts BOOLEAN NOT NULL DEFAULT FALSE;

PRAGMA user_version = 2;
