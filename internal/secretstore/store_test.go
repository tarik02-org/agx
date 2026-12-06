package secretstore_test

import (
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"github.com/tarik02-org/agx/internal/secretstore"
	"github.com/tarik02-org/agx/internal/storage/storagetest"
)

func TestGetDuringWrite(t *testing.T) {
	keyring.MockInit()
	dir := t.TempDir()
	db := storagetest.State(t, dir)
	store := secretstore.New(db, dir, "test")
	if err := store.Set("token", "stored"); err != nil {
		t.Fatal(err)
	}
	// Another daemon task holds the write lock on the same handle, as a launch record does.
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(t.Context(), "DELETE FROM secrets"); err != nil {
		t.Fatal(err)
	}
	type result struct {
		value string
		err   error
	}
	done := make(chan result, 1)
	go func() {
		value, err := store.Get("token")
		done <- result{value, err}
	}()
	select {
	case r := <-done:
		if r.err != nil || r.value != "stored" {
			t.Fatalf("Get during a write = %q, %v", r.value, r.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Get waited for the writer")
	}
}

func TestConfigurationsKeepSeparateKeys(t *testing.T) {
	keyring.MockInit()
	dirA, dirB := t.TempDir(), t.TempDir()
	dbA, dbB := storagetest.State(t, dirA), storagetest.State(t, dirB)
	if err := secretstore.New(dbA, dirA, "a").Set("token", "a"); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.New(dbB, dirB, "b").Set("token", "b"); err != nil {
		t.Fatal(err)
	}
	// A keychain that lost one configuration's key leaves the other's secrets readable.
	if err := keyring.Delete("agx", "master-key-b"); err != nil {
		t.Fatal(err)
	}
	if got, err := secretstore.New(dbA, dirA, "a").Get("token"); err != nil || got != "a" {
		t.Fatalf("secret of a = %q, %v", got, err)
	}
	if _, err := secretstore.New(dbB, dirB, "b").
		Get("token"); err == nil ||
		!strings.Contains(err.Error(), "no master key") {
		t.Fatalf("secret of b without its key: %v", err)
	}
}
