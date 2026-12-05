package secretstore_test

import (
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
	store := secretstore.New(db, dir)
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
