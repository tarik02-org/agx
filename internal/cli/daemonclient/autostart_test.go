package daemonclient

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/gofrs/flock"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
)

func TestDaemonAction(t *testing.T) {
	for _, test := range []struct {
		name  string
		state daemonState
		want  daemonAction
	}{
		{"running", daemonState{reachable: true}, useDaemon},
		{"newer client", daemonState{reachable: true, newer: true}, replaceDaemon},
		{"slow", daemonState{slow: true, newer: true}, useDaemon},
		{"missing", daemonState{discovery: errors.New("missing")}, startNewDaemon},
		{"stale", daemonState{}, startNewDaemon},
		{"stopping", daemonState{stopping: true, newer: true}, awaitNewDaemon},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := test.state.action(); got != test.want {
				t.Fatalf("action = %d, want %d", got, test.want)
			}
		})
	}
}

func TestNewerVersion(t *testing.T) {
	for _, test := range []struct {
		a, b string
		want bool
	}{
		{"1.2.4", "1.2.3", true},
		{"1.10.0", "1.9.9", true},
		{"1.2.3", "1.2.3", false},
		{"1.2.3", "1.2.4", false},
		{"0.0.0+nightly.125.abc1234", "0.0.0+nightly.124.def5678", true},
		{"0.0.0+nightly.124.abc1234", "0.0.0+nightly.125.def5678", false},
		{"0.0.0+nightly.124.abc1234", "0.0.0+nightly.124.def5678", false},
		{"1.2.3+nightly.1.abc1234", "1.2.3", true},
		{"1.3.0", "1.2.3+nightly.40.abc1234", true},
		{"dev", "1.2.3", false},
		{"1.2.3", "dev", false},
		{"0.0.0-dev+abc1234", "0.0.0+nightly.1.abc1234", false},
		// Nix builds carry their commit's time.
		{"0.0.0-dev.20261111205409+abc1234", "0.0.0-dev.20261110101010+def5678", true},
		{"0.0.0-dev.20261110101010+def5678", "0.0.0-dev.20261111205409+abc1234", false},
		{"0.0.0-dev.20261111205409+abc1234", "0.0.0-dev+def5678", true},
		{"1.2.3", "", false},
	} {
		if got := newerVersion(test.a, test.b); got != test.want {
			t.Errorf("newerVersion(%q, %q) = %v, want %v", test.a, test.b, got, test.want)
		}
	}
}

func TestCrashed(t *testing.T) {
	paths := platform.Paths{Runtime: t.TempDir()}
	discovery := func(instance string) {
		t.Helper()
		b, err := json.Marshal(control.Discovery{
			InstanceID: instance,
			URL:        "http://127.0.0.1:4000",
			Token:      "token",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(paths.Runtime, "daemon.json"), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if Crashed(paths, "used") {
		t.Fatal("crashed without discovery, as after a daemon stopped")
	}
	discovery("used")
	if !Crashed(paths, "used") {
		t.Fatal("not crashed with discovery left behind and the lock free")
	}
	discovery("next")
	if Crashed(paths, "used") {
		t.Fatal("crashed although another daemon replaced the one in use")
	}
	discovery("used")
	holdStartupLock(t, paths)
	if Crashed(paths, "used") {
		t.Fatal("crashed although a daemon holds the startup lock, as while it shuts down")
	}
}

func TestAutostart(t *testing.T) {
	off, on := false, true
	for _, test := range []struct {
		name   string
		env    string
		config *config.Config
		want   bool
	}{
		{"default", "", nil, true},
		{"unset field", "", &config.Config{}, true},
		{"enabled", "", &config.Config{Daemon: config.Daemon{Autostart: &on}}, true},
		{"disabled", "", &config.Config{Daemon: config.Daemon{Autostart: &off}}, false},
		{"environment", "1", &config.Config{Daemon: config.Daemon{Autostart: &on}}, false},
		{"environment zero", "0", nil, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("AGX_NO_AUTOSTART", test.env)
			if got := Autostart(test.config); got != test.want {
				t.Fatalf("autostart = %v, want %v", got, test.want)
			}
		})
	}
}

// holdStartupLock holds the lock a serving daemon holds, for a test server standing in for one.
func holdStartupLock(t *testing.T, paths platform.Paths) {
	t.Helper()
	lock := flock.New(filepath.Join(paths.Runtime, "daemon.lock"))
	if ok, err := lock.TryLock(); err != nil || !ok {
		t.Fatalf("startup lock: %v %v", ok, err)
	}
	t.Cleanup(func() { _ = lock.Unlock() })
}
