-- +goose Up
ALTER TABLE local_mcp ADD COLUMN skills BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE local_harnesses ADD COLUMN mcp_skills TEXT NOT NULL DEFAULT '';

PRAGMA user_version = 5;
