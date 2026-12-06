package storage_test

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"github.com/pressly/goose/v3"
	"github.com/zalando/go-keyring"

	"github.com/tarik02-org/agx/internal/daemon/daemonstate"
	"github.com/tarik02-org/agx/internal/secretstore"
	"github.com/tarik02-org/agx/internal/storage"
	"github.com/tarik02-org/agx/internal/storage/storagetest"
)

// sharedState creates the state database configurations shared in dir, at the last schema
// before each had its own.
func sharedState(t *testing.T, dir string) *sql.DB {
	t.Helper()
	files, err := filepath.Glob(filepath.Join("state", "00[1-6]_*.sql"))
	if err != nil || len(files) != 6 {
		t.Fatalf("migrations before ADR 0037: %v, %v", files, err)
	}
	schema := fstest.MapFS{}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		schema[filepath.Base(file)] = &fstest.MapFile{Data: data}
	}
	db, err := sql.Open("sqlite", storage.State(dir))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectSQLite3, db, schema)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Up(t.Context()); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestAdoptSharedKeepsSecretsReadable(t *testing.T) {
	keyring.MockInit()
	root := t.TempDir()
	configA, configB := filepath.Join(root, "a.yaml"), filepath.Join(root, "b.yaml")
	shared := sharedState(t, root)
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	if err := keyring.Set("agx", "master-key", base64.StdEncoding.EncodeToString(key)); err != nil {
		t.Fatal(err)
	}
	sealed, err := secretstore.Seal(key, "token", "kept")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for _, statement := range []struct {
		query string
		args  []any
	}{
		{"INSERT INTO secrets(key, ciphertext) VALUES ('token', ?)", []any{sealed}},
		{"INSERT INTO daemon_state(configuration, port) VALUES (?, 4100), (?, 4200)", []any{configA, configB}},
		{
			"INSERT INTO revocations(configuration, launch, revoked_at) VALUES (?, 'revoked-a', ?), (?, 'revoked-b', ?)",
			[]any{configA, now.UnixNano(), configB, now.UnixNano()},
		},
	} {
		if _, err := shared.ExecContext(t.Context(), statement.query, statement.args...); err != nil {
			t.Fatal(err)
		}
	}
	dirA, dirB := filepath.Join(root, "a"), filepath.Join(root, "b")

	// Of several configurations that used it, one that is not the default does not adopt it.
	if adopted, err := storage.AdoptShared(t.Context(), root, dirB, configB, false); adopted || err != nil {
		t.Fatalf("a configuration besides the default adopted it: %v, %v", adopted, err)
	}
	if _, err := os.Stat(storage.State(dirB)); !os.IsNotExist(err) {
		t.Fatalf("state of the configuration that did not adopt: %v", err)
	}
	if adopted, err := storage.AdoptShared(t.Context(), root, dirA, configA, true); !adopted || err != nil {
		t.Fatalf("the default configuration did not adopt it: %v, %v", adopted, err)
	}
	if adopted, err := storage.AdoptShared(t.Context(), root, dirA, configA, true); adopted || err != nil {
		t.Fatalf("adopted again over its own state: %v, %v", adopted, err)
	}
	dbA := storagetest.State(t, dirA)

	// Another configuration storing a secret first keeps its key apart.
	if err := secretstore.New(storagetest.State(t, dirB), dirB, "b").Set("token", "other"); err != nil {
		t.Fatal(err)
	}
	if got, err := secretstore.New(dbA, dirA, "a").Get("token"); err != nil || got != "kept" {
		t.Fatalf("adopted secret = %q, %v", got, err)
	}
	// From then on the adopted store needs the shared key no more.
	if err := keyring.Delete("agx", "master-key"); err != nil {
		t.Fatal(err)
	}
	if got, err := secretstore.New(dbA, dirA, "a").Get("token"); err != nil || got != "kept" {
		t.Fatalf("adopted secret without the shared key = %q, %v", got, err)
	}

	state, err := daemonstate.New(dbA, configA).Load(now)
	if err != nil {
		t.Fatal(err)
	}
	if _, other := state.Revoked["revoked-b"]; state.Port != 4100 || len(state.Revoked) != 1 || other {
		t.Fatalf("adopted daemon state = %+v", state)
	}
	var daemons int
	if err := shared.QueryRowContext(t.Context(), "SELECT count(*) FROM daemon_state").Scan(&daemons); err != nil ||
		daemons != 2 {
		t.Fatalf("the shared database changed: %d daemons, %v", daemons, err)
	}
}
