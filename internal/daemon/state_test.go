package daemon

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/daemon/daemonstate"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/storage"
	"github.com/tarik02-org/agx/internal/storage/storagetest"
)

func stateServer(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	return &Server{
		paths: platform.Paths{
			Runtime: filepath.Join(dir, "runtime"),
			Cache:   dir,
			State:   filepath.Join(dir, "state"),
		},
		state:    storagetest.State(t, filepath.Join(dir, "state")),
		launches: map[string]*launch{},
		revoked:  map[string]time.Time{},
		port:     4242,
		changed:  &notifier{},
	}
}

func TestStateKeepsRecentRevocations(t *testing.T) {
	s := stateServer(t)
	now := time.Now()
	s.revoked["old"] = now.Add(-daemonstate.RevokedRetention - time.Minute)
	s.revoked["new"] = now.Add(-time.Minute)
	s.saveState()
	state, err := daemonstate.New(s.state, s.paths.Config).Load(now)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := state.Revoked["new"]; state.Port != 4242 || len(state.Revoked) != 1 || !ok {
		t.Fatalf("state = %+v", state)
	}
}

func TestAttachable(t *testing.T) {
	s := stateServer(t)
	held := func(id string, state v1.Launch_State) {
		s.launches[id] = &launch{
			view:      &v1.Launch{Id: id, State: state},
			grant:     verifier("grant"),
			lifecycle: verifier("lifecycle"),
		}
	}
	held("running", v1.Launch_STATE_RUNNING)
	held("expired", v1.Launch_STATE_EXPIRED)
	held("finished", v1.Launch_STATE_FINISHED)
	s.revoked["revoked"] = time.Now()
	if l, err := s.attachable("running", "grant", "lifecycle"); err != nil || l != s.launches["running"] {
		t.Errorf("held launch = %v, %v", l, err)
	}
	for _, id := range []string{"expired", "unknown"} {
		if l, err := s.attachable(id, "grant", "lifecycle"); err != nil || l != nil {
			t.Errorf("%s launch = %v, %v", id, l, err)
		}
	}
	if _, err := s.attachable("running", "other", "lifecycle"); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Errorf("foreign grant: %v", err)
	}
	for id, how := range map[string]string{"finished": "finished", "revoked": "revoked"} {
		var e *connect.Error
		if _, err := s.attachable(
			id,
			"grant",
			"lifecycle",
		); !errors.As(err, &e) ||
			e.Meta().Get(control.EndedHeader) != how {
			t.Errorf("%s launch: %v", id, err)
		}
	}
}

func TestRevokingExpiredLaunchRefusesAttaching(t *testing.T) {
	s := stateServer(t)
	expired := func(id, parent string) {
		s.launches[id] = &launch{
			view:      &v1.Launch{Id: id, ParentLaunchId: parent, State: v1.Launch_STATE_EXPIRED},
			grant:     verifier("grant"),
			lifecycle: verifier("lifecycle"),
		}
	}
	expired("process", "")
	expired("thread", "process")
	if _, err := s.RevokeLaunch(
		t.Context(),
		connect.NewRequest(&v1.RevokeLaunchRequest{LaunchId: "process"}),
	); err != nil {
		t.Fatal(err)
	}
	var e *connect.Error
	if _, err := s.attachable("process", "grant", "lifecycle"); !errors.As(err, &e) ||
		e.Meta().Get(control.EndedHeader) != "revoked" {
		t.Errorf("attaching the revoked launch: %v", err)
	}
	if _, ok := s.revoked["thread"]; !ok || s.launches["thread"].view.State != v1.Launch_STATE_REVOKED {
		t.Errorf("thread launch = %v, revoked %v", s.launches["thread"].view.State, ok)
	}
	state, err := daemonstate.New(s.state, s.paths.Config).Load(time.Now())
	if _, ok := state.Revoked["process"]; err != nil || !ok {
		t.Errorf("saved state = %+v, %v", state, err)
	}
}

func TestExpiredLaunchKeepsItsFilesUntilRevoked(t *testing.T) {
	s := stateServer(t)
	s.clients = mcpclient.NewPool()
	dir := filepath.Join(s.paths.Cache, "launches", "held")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	l := &launch{view: &v1.Launch{Id: "held", State: v1.Launch_STATE_RUNNING}, cancel: func() {}}
	s.launches["held"] = l
	s.mu.Lock()
	s.end(l, v1.Launch_STATE_EXPIRED)
	s.mu.Unlock()
	// The wrapper may attach the launch again, whose harness still reads these files.
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("expiry removed the launch files: %v", err)
	}
	s.mu.Lock()
	s.end(l, v1.Launch_STATE_REVOKED)
	s.mu.Unlock()
	eventually(t, "launch files removed", func() bool {
		_, err := os.Stat(dir)
		return errors.Is(err, fs.ErrNotExist)
	})
}

func TestSweepKeepsHeldAndNewLaunchFiles(t *testing.T) {
	s := stateServer(t)
	s.launches["held"] = &launch{view: &v1.Launch{Id: "held"}}
	old := time.Now().Add(-time.Hour)
	for _, id := range []string{"held", "gone", "new", "other"} {
		dir := filepath.Join(s.paths.Cache, "launches", id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		owner := s.paths.Config
		if id == "other" {
			owner += "/other"
		}
		writeFile(t, filepath.Join(dir, "configuration"), owner)
		if id != "new" {
			if err := os.Chtimes(dir, old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	s.sweep(time.Now().Add(-time.Minute))
	for id, kept := range map[string]bool{"held": true, "gone": false, "new": true, "other": true} {
		_, err := os.Stat(filepath.Join(s.paths.Cache, "launches", id))
		if (err == nil) != kept {
			t.Errorf("%s: kept %v, want %v", id, err == nil, kept)
		}
	}
}

func TestRemoveAbandonedTemporaries(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	files := map[string]time.Duration{
		".agx-123":            time.Hour,
		".agx-456":            time.Minute,
		".agx-shim-1":         time.Hour,
		"daemon-state.json":   time.Hour,
		"launch-records.json": time.Hour,
	}
	for name, age := range files {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
	}
	removeAbandonedTemporaries(dir, now)
	for name := range files {
		_, err := os.Stat(filepath.Join(dir, name))
		// Only the old temporary is abandoned; a recent one may belong to a write in progress.
		if gone := errors.Is(err, fs.ErrNotExist); gone != (name == ".agx-123") {
			t.Errorf("%s: removed %v", name, gone)
		}
	}
}

func TestServeRejectsCorruptState(t *testing.T) {
	dir := t.TempDir()
	paths := platform.Paths{
		Config:  filepath.Join(dir, "agx.yaml"),
		Runtime: filepath.Join(dir, "runtime"),
		Cache:   dir,
		State:   filepath.Join(dir, "state"),
	}
	if err := os.MkdirAll(paths.State, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.State(paths.State), bytes.Repeat([]byte("invalid"), 1024), 0o600); err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	close(stop)
	err := Serve(t.Context(), stop, paths, adapters.NewRegistry(), config.Builtins{})
	if err == nil {
		t.Fatalf("corrupt state was accepted: %v", err)
	}
}

// A state directory has one daemon: another one of it, through the same runtime directory or
// another cache, refuses to start and leaves the first serving.
func TestStateDirectoryHasOneDaemon(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AGX_STATE", filepath.Join(dir, "state"))
	derive := func(cache string) platform.Paths {
		paths := platform.Paths{Config: filepath.Join(dir, "agx.yaml"), Cache: filepath.Join(dir, cache)}
		if err := paths.Derive(); err != nil {
			t.Fatal(err)
		}
		return paths
	}
	first := derive("cache")
	stop := make(chan struct{})
	served := make(chan error, 1)
	go func() { served <- Serve(t.Context(), stop, first, adapters.NewRegistry(), config.Builtins{}) }()
	var discovery control.Discovery
	eventually(t, "the first daemon serving", func() bool {
		var err error
		discovery, err = control.ReadDiscovery(first)
		return err == nil
	})
	stopped := make(chan struct{})
	close(stopped)
	for _, second := range []struct {
		paths platform.Paths
		want  string
	}{
		{first, "daemon is already running"},
		{derive("another-cache"), "is in use by another daemon"},
	} {
		if err := Serve(
			t.Context(), stopped, second.paths, adapters.NewRegistry(), config.Builtins{},
		); err == nil || !strings.Contains(err.Error(), second.want) {
			t.Errorf("second daemon with cache %s: %v, want %q", second.paths.Cache, err, second.want)
		}
	}
	if current, err := control.ReadDiscovery(first); err != nil || current.InstanceID != discovery.InstanceID {
		t.Errorf("discovery after a second daemon = %+v, %v", current, err)
	}
	close(stop)
	if err := <-served; err != nil {
		t.Fatal(err)
	}
}

// Once a stop request is answered, the daemon is stopping for whoever probes it next, so a command
// right after agx daemon stop waits for the next daemon instead of using this one until its
// listener closes.
func TestStoppedDaemonProbesAsStopping(t *testing.T) {
	s := stateServer(t)
	s.drain, s.stop = newDrain(), make(chan struct{})
	probe := connect.NewRequest(&v1.GetRuntimeRequest{ProbeOnly: true})
	if _, err := s.GetRuntime(t.Context(), probe); err != nil {
		t.Fatalf("probe of a serving daemon: %v", err)
	}
	if _, err := s.Stop(t.Context(), connect.NewRequest(&v1.StopRequest{})); err != nil {
		t.Fatal(err)
	}
	var e *connect.Error
	if _, err := s.GetRuntime(t.Context(), probe); !errors.As(err, &e) || e.Meta().Get(control.StoppingHeader) == "" {
		t.Fatalf("probe after the stop answered: %v", err)
	}
}
