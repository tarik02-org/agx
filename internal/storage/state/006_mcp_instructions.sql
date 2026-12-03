-- +goose Up
ALTER TABLE local_mcp ADD COLUMN instructions BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE local_mcp ADD COLUMN instructions_order INTEGER NOT NULL DEFAULT 0;

PRAGMA user_version = 6;
