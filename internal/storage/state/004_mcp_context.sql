-- +goose Up
ALTER TABLE local_mcp ADD COLUMN context_cwd BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE local_mcp ADD COLUMN context_git_remote BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE local_mcp ADD COLUMN context_session BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE local_mcp ADD COLUMN context_harness BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE local_mcp ADD COLUMN context_tags BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE local_scope_tags (
    root TEXT NOT NULL,
    scope_position INTEGER NOT NULL,
    position INTEGER NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY(root,scope_position,position),
    FOREIGN KEY(root,scope_position) REFERENCES local_scopes(root,position) ON DELETE CASCADE
);

PRAGMA user_version = 4;
