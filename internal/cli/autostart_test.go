package cli

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/tarik02-org/agx/internal/cli/wrapper"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/platform"
)

// The fragments the command line was loaded from decide, unless --config named another root.
func TestConfiguredAutostart(t *testing.T) {
	t.Setenv("AGX_NO_AUTOSTART", "")
	dir := t.TempDir()
	root := filepath.Join(dir, "agx.yaml")
	if err := os.WriteFile(root, []byte("daemon: {autostart: false}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	on := true
	loaded := wrapper.Definitions{Path: root, Config: &config.Config{Daemon: config.Daemon{Autostart: &on}}}
	if !(&app{paths: platform.Paths{Config: root}, harnesses: loaded}).autostart() {
		t.Error("the loaded fragments were read again")
	}
	loaded.Path = filepath.Join(dir, "other.yaml")
	if (&app{paths: platform.Paths{Config: root}, harnesses: loaded}).autostart() {
		t.Error("fragments of another root configuration decided")
	}
}
