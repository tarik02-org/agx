package daemon

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/gofrs/flock"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
)

// A stopping daemon removes its discovery last: once discovery is gone, it released the state
// directory, so a daemon starting then is not refused for a state directory in use.
func TestDaemonRemovesDiscoveryLast(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AGX_STATE", filepath.Join(dir, "state"))
	paths := platform.Paths{Config: filepath.Join(dir, "agx.yaml"), Cache: filepath.Join(dir, "cache")}
	if err := paths.Derive(); err != nil {
		t.Fatal(err)
	}
	discoveryPath := filepath.Join(paths.Runtime, "daemon.json")
	stateLock := flock.New(filepath.Join(paths.State, "daemon.lock"))
	// The window is short; several shutdowns make missing it unlikely.
	for range 5 {
		stop := make(chan struct{})
		served := make(chan error, 1)
		go func() { served <- Serve(t.Context(), stop, paths, adapters.NewRegistry(), config.Builtins{}) }()
		eventually(t, "the daemon serving", func() bool {
			_, err := control.ReadDiscovery(paths)
			return err == nil
		})
		close(stop)
		for {
			if _, err := os.Stat(discoveryPath); errors.Is(err, fs.ErrNotExist) {
				break
			}
		}
		ok, err := stateLock.TryLock()
		if err != nil {
			t.Fatal(err)
		}
		if ok {
			_ = stateLock.Unlock()
		}
		if err := <-served; err != nil {
			t.Fatal(err)
		}
		if !ok {
			t.Fatal("discovery was removed while the daemon still held the state directory")
		}
	}
}
