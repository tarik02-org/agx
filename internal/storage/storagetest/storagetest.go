// Package storagetest opens agx databases for tests, as the daemon does at startup.
package storagetest

import (
	"context"
	"database/sql"
	"testing"

	"github.com/tarik02-org/agx/internal/storage"
)

// State opens the state database in dir until the test ends, without binding it to a root
// configuration.
func State(t testing.TB, dir string) *sql.DB {
	t.Helper()
	return open(t, func(ctx context.Context, path string) (*sql.DB, error) {
		return storage.Open(ctx, path, "")
	}, storage.State(dir))
}

// Cache opens the cache database in dir until the test ends.
func Cache(t testing.TB, dir string) *sql.DB {
	t.Helper()
	return open(t, storage.OpenCache, storage.Cache(dir))
}

func open(t testing.TB, open func(context.Context, string) (*sql.DB, error), path string) *sql.DB {
	t.Helper()
	db, err := open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}
