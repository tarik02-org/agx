package storage_test

import (
	"encoding/json"
	"errors"
	"fmt"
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

var grant = []byte("0123456789abcdef0123456789abcdef")

// legacyState creates a state database of schema 6 in dir, as daemons of the configurations
// shared it, with a secret and each configuration's port, revocation, launch attachment and
// local configuration. The rows of the configuration at index i name launch-i.
func legacyState(t *testing.T, dir string, configurations ...string) {
	t.Helper()
	legacy := storage.StateAt(t, storage.State(dir), 6)
	if err := secretstore.New(legacy, dir).Set("token", "stored secret"); err != nil {
		t.Fatal(err)
	}
	revoked := time.Now().Add(-time.Hour)
	for i, configuration := range configurations {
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
				[]any{configuration, fmt.Sprintf("launch-%d", i), revoked.UnixNano()},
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
}

// open opens the state database in dir for configuration until the test ends.
func open(t *testing.T, dir, configuration string) error {
	t.Helper()
	db, err := storage.Open(t.Context(), storage.State(dir), configuration)
	if err == nil {
		t.Cleanup(func() { _ = db.Close() })
	}
	return err
}

// refused checks that opening the state database in dir for configuration fails, naming bound.
func refused(t *testing.T, dir, configuration, bound string) {
	t.Helper()
	var e *platform.BoundError
	if err := open(t, dir, configuration); !errors.As(err, &e) || e.Bound != bound {
		t.Errorf("opening for %s: %v, want it bound to %s", configuration, err, bound)
	}
}

// A state database the daemons of several configurations shared keeps the rows of the default
// configuration, which it is bound to from then on, and its secrets.
func TestSharedStateKeepsBoundConfiguration(t *testing.T) {
	keyring.MockInit()
	bound, err := platform.DefaultConfig()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	other := filepath.Join(dir, "other", "agx.yaml")
	legacyState(t, dir, bound, other)

	db, err := storage.Open(t.Context(), storage.State(dir), bound)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	store := daemonstate.New(db, bound)
	state, err := store.Load(time.Now())
	if _, ok := state.Revoked["launch-0"]; err != nil || state.Port != 4000 || len(state.Revoked) != 1 || !ok {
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
	refused(t, dir, other, bound)
}

// Only the default configuration claims a state database the daemons of several configurations
// shared; another one finds it untouched, and the default one keeps its rows.
func TestOnlyDefaultConfigurationClaimsSharedState(t *testing.T) {
	keyring.MockInit()
	defaultRoot, err := platform.DefaultConfig()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	temporary := filepath.Join(dir, "tmp", "agx.yaml")
	legacyState(t, dir, defaultRoot, temporary)
	refused(t, dir, temporary, defaultRoot)
	if err := open(t, dir, defaultRoot); err != nil {
		t.Fatal(err)
	}
	refused(t, dir, temporary, defaultRoot)

	// Shared by configurations none of which is the default, it is left to the default one.
	dir = t.TempDir()
	legacyState(t, dir, temporary, filepath.Join(dir, "other", "agx.yaml"))
	refused(t, dir, temporary, defaultRoot)
}

// A state database only one configuration used belongs to it, default or not; an empty one to the
// first configuration that opens it.
func TestSingleConfigurationClaimsItsState(t *testing.T) {
	keyring.MockInit()
	dir := t.TempDir()
	only, other := filepath.Join(dir, "only", "agx.yaml"), filepath.Join(dir, "other", "agx.yaml")
	legacyState(t, dir, only)
	refused(t, dir, other, only)
	if err := open(t, dir, only); err != nil {
		t.Fatal(err)
	}

	dir = t.TempDir()
	if err := open(t, dir, other); err != nil {
		t.Fatal(err)
	}
	refused(t, dir, only, other)
}
