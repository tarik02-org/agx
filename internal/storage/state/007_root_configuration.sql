-- +goose Up
-- The root configuration a state directory belongs to; its daemon is the only one using it.
CREATE TABLE root_configuration (id INTEGER PRIMARY KEY CHECK(id = 1), path TEXT NOT NULL);

PRAGMA user_version = 7;
