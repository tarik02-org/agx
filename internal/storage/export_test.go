package storage

import (
	"database/sql"
	"io/fs"
	"testing"

	"github.com/pressly/goose/v3"
)

// StateAt creates the state database at path with the schema of version, as an earlier agx left
// it, and opens it until the test ends.
func StateAt(t testing.TB, path string, version int64) *sql.DB {
	t.Helper()
	schema, err := fs.Sub(migrations, "state")
	if err != nil {
		t.Fatal(err)
	}
	db, err := connect(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectSQLite3, db, schema)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(t.Context(), version); err != nil {
		t.Fatal(err)
	}
	return db
}
