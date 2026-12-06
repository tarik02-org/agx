package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/gofrs/flock"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/gen/agx/v1/agxv1connect"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/securefs"
	"github.com/tarik02-org/agx/internal/storage"
)

// earlierDaemon stands in for the daemon of an agx before ADR 0037 serving the root configuration
// of paths: it holds the startup lock in the runtime directory named after the configuration and
// serves the discovery there. It counts the stop requests it is sent, and exits on one when exits
// is true.
func earlierDaemon(t *testing.T, paths platform.Paths, exits bool) *atomic.Int32 {
	t.Helper()
	hash := sha256.Sum256([]byte(paths.Config))
	runtime := filepath.Join(paths.Cache, "runtime", hex.EncodeToString(hash[:6]))
	if err := securefs.EnsureDir(runtime); err != nil {
		t.Fatal(err)
	}
	lock := flock.New(filepath.Join(runtime, "daemon.lock"))
	if ok, err := lock.TryLock(); err != nil || !ok {
		t.Fatalf("startup lock: %v %v", ok, err)
	}
	t.Cleanup(func() { _ = lock.Unlock() })
	discovery := filepath.Join(runtime, "daemon.json")
	stops := &atomic.Int32{}
	server := httptest.NewServer(connect.NewUnaryHandler(
		agxv1connect.RuntimeServiceStopProcedure,
		func(_ context.Context, req *connect.Request[v1.StopRequest]) (*connect.Response[v1.StopResponse], error) {
			if req.Header().Get("Authorization") != "Bearer earlier-token" {
				return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("wrong credential"))
			}
			stops.Add(1)
			if exits {
				go func() {
					time.Sleep(50 * time.Millisecond)
					_ = os.Remove(discovery)
					_ = lock.Unlock()
				}()
			}
			return connect.NewResponse(&v1.StopResponse{}), nil
		},
	))
	t.Cleanup(server.Close)
	if err := securefs.WritePrivateJSON(discovery, control.Discovery{
		Version: "0.2.1", InstanceID: "earlier", URL: server.URL, Token: "earlier-token",
		Config: paths.Config, PID: 4242,
	}); err != nil {
		t.Fatal(err)
	}
	return stops
}

func upgradePaths(t *testing.T) platform.Paths {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("AGX_STATE", filepath.Join(dir, "state"))
	paths := platform.Paths{Config: filepath.Join(dir, "agx.yaml"), Cache: filepath.Join(dir, "cache")}
	if err := paths.Derive(); err != nil {
		t.Fatal(err)
	}
	return paths
}

// A daemon of this version stops the one an earlier agx runs for its configuration before it
// opens the state database.
func TestDaemonStopsEarlierDaemon(t *testing.T) {
	paths := upgradePaths(t)
	stops := earlierDaemon(t, paths, true)
	stop := make(chan struct{})
	close(stop)
	if err := Serve(t.Context(), stop, paths, adapters.NewRegistry(), config.Builtins{}); err != nil {
		t.Fatal(err)
	}
	if n := stops.Load(); n != 1 {
		t.Errorf("earlier daemon was sent %d stop requests", n)
	}
	if _, err := os.Stat(storage.State(paths.State)); err != nil {
		t.Errorf("state database: %v", err)
	}
}

// A daemon of an earlier agx that does not stop keeps this one from starting, before it touches
// the state database.
func TestEarlierDaemonThatKeepsRunningRefusesStart(t *testing.T) {
	saved := earlierStopWait
	earlierStopWait = 100 * time.Millisecond
	t.Cleanup(func() { earlierStopWait = saved })
	paths := upgradePaths(t)
	stops := earlierDaemon(t, paths, false)
	stop := make(chan struct{})
	close(stop)
	err := Serve(t.Context(), stop, paths, adapters.NewRegistry(), config.Builtins{})
	if err == nil || !strings.Contains(err.Error(), "pid 4242") || !strings.Contains(err.Error(), "agx daemon stop") {
		t.Fatalf("start beside a running earlier daemon: %v", err)
	}
	if n := stops.Load(); n != 1 {
		t.Errorf("earlier daemon was sent %d stop requests", n)
	}
	if _, err := os.Stat(storage.State(paths.State)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("state database beside a running earlier daemon: %v", err)
	}
}
