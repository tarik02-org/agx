package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tarik02-org/agx/internal/cli/daemonclient"
	"github.com/tarik02-org/agx/internal/platform"
)

// A state directory belongs to the root configuration that used it first. Another configuration
// needs a state directory of its own, whose daemon runs beside the first one's.
func TestStateDirectoryBelongsToOneConfiguration(t *testing.T) {
	isolate(t, "")
	first, err := platform.CanonicalFile(os.Getenv("AGX_CONFIG"))
	if err != nil {
		t.Fatal(err)
	}
	second, _ := writeConfig(t, t.TempDir(), "")
	refused := func(what string) {
		t.Helper()
		d := failJSON(t, 1, "--json", "--config", second, "daemon", "start")
		if !strings.Contains(d.Message, "belongs to configuration "+first) ||
			!strings.Contains(d.Message, "AGX_STATE") {
			t.Fatalf("second configuration with %s: %s", what, d.Message)
		}
	}
	okJSON(t, nil, "daemon", "start")
	refused("the first one's daemon running")
	okJSON(t, nil, "daemon", "stop")
	paths, err := platform.DefaultPaths()
	if err != nil {
		t.Fatal(err)
	}
	if err := paths.Derive(); err != nil {
		t.Fatal(err)
	}
	if err := daemonclient.AwaitExit(t.Context(), paths, 10*time.Second); err != nil {
		t.Fatal(err)
	}
	refused("the first one's state database")

	okJSON(t, nil, "daemon", "start")
	t.Setenv("AGX_STATE", filepath.Join(t.TempDir(), "state"))
	okJSON(t, nil, "--config", second, "daemon", "start")
	if files, err := filepath.Glob(
		filepath.Join(os.Getenv("AGX_CACHE"), "runtime", "*", "daemon.json"),
	); err != nil || len(files) != 2 {
		t.Fatalf("daemons running: %v, %v", files, err)
	}
}
