-- +goose Up
ALTER TABLE local_mcp ADD COLUMN hub BOOLEAN NOT NULL DEFAULT FALSE;

PRAGMA user_version = 4;
