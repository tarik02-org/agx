package storage_test

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"github.com/tarik02-org/agx/internal/daemon/daemonstate"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/secretstore"
	"github.com/tarik02-org/agx/internal/storage"
)

// A state database the daemons of several configurations shared keeps the rows of the
// configuration that opens it first, which it is bound to from then on, and its secrets.
func TestSharedStateKeepsBoundConfiguration(t *testing.T) {
	keyring.MockInit()
	dir := t.TempDir()
	path := storage.State(dir)
	bound, other := filepath.Join(dir, "bound", "agx.yaml"), filepath.Join(dir, "other", "agx.yaml")
	grant := []byte("0123456789abcdef0123456789abcdef")
	revoked := time.Now().Add(-time.Hour)

	legacy := storage.StateAt(t, path, 6)
	if err := secretstore.New(legacy, dir).Set("token", "stored secret"); err != nil {
		t.Fatal(err)
	}
	for i, configuration := range []string{bound, other} {
		attachment, err := json.Marshal(daemonstate.Attachment{Inputs: map[string]string{"OWNER": configuration}})
		if err != nil {
			t.Fatal(err)
		}
		// Attachments were sealed under their configuration, launch and server.
		sealed, err := secretstore.Seal(grant, configuration+"\x00launch\x00docs", string(attachment))
		if err != nil {
			t.Fatal(err)
		}
		for _, statement := range []struct {
			query string
			args  []any
		}{
			{"INSERT INTO daemon_state(configuration, port) VALUES (?, ?)", []any{configuration, 4000 + i}},
			{
				"INSERT INTO revocations(configuration, launch, revoked_at) VALUES (?, ?, ?)",
				[]any{configuration, filepath.Base(filepath.Dir(configuration)), revoked.UnixNano()},
			},
			{
				"INSERT INTO launch_attachments(configuration, launch, mcp, sealed) VALUES (?, 'launch', 'docs', ?)",
				[]any{configuration, sealed},
			},
			{"INSERT INTO configurations(root, revision) VALUES (?, 3)", []any{configuration}},
			{"INSERT INTO local_scopes(root, position, directory) VALUES (?, 0, '/work')", []any{configuration}},
		} {
			if _, err := legacy.ExecContext(t.Context(), statement.query, statement.args...); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := legacy.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := storage.Open(t.Context(), path, bound)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	store := daemonstate.New(db, bound)
	state, err := store.Load(time.Now())
	if _, ok := state.Revoked["bound"]; err != nil || state.Port != 4000 || len(state.Revoked) != 1 || !ok {
		t.Errorf("daemon state = %+v, %v", state, err)
	}
	attachments, err := store.Attachments(t.Context(), "launch", grant)
	if err != nil || len(attachments) != 1 || attachments["docs"].Inputs["OWNER"] != bound {
		t.Errorf("attachments = %+v, %v", attachments, err)
	}
	var roots []string
	rows, err := db.QueryContext(t.Context(), "SELECT root FROM configurations UNION ALL SELECT root FROM local_scopes")
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var root string
		if err := rows.Scan(&root); err != nil {
			t.Fatal(err)
		}
		roots = append(roots, root)
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(roots, []string{bound, bound}) {
		t.Errorf("local configuration roots = %q", roots)
	}
	// The secret store keeps its key under the keychain item it always had.
	if value, err := secretstore.New(db, dir).Get("token"); err != nil || value != "stored secret" {
		t.Errorf("secret = %q, %v", value, err)
	}
	if _, err := keyring.Get("agx", "master-key"); err != nil {
		t.Errorf("keychain item of the secret store's key: %v", err)
	}

	var refused *platform.BoundError
	if _, err := storage.Open(t.Context(), path, other); !errors.As(err, &refused) || refused.Bound != bound {
		t.Errorf("opening for another configuration: %v", err)
	}
}
