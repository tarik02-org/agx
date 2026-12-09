package daemon

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/adapters/builtin"
	"github.com/tarik02-org/agx/internal/launchcontext"
)

func TestSnapshotContext(t *testing.T) {
	s, dir := editorServer(t, `scopes:
  - directory: work
    tags: ["org:bb"]
  - directory: work
    harnesses: [codex]
    tags: ["runtime:codex"]
harnesses:
  codex-lb:
    base: codex
`)
	writeFile(t, filepath.Join(dir, "work", ".keep"), "")
	s.builtins = builtin.Registry().Builtins(nil)
	c, err := s.reload()
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := c.Resolve(filepath.Join(dir, "work"), "codex-lb")
	if err != nil {
		t.Fatal(err)
	}
	lc := launchcontext.Of(snapshot, "launch-1")
	if lc.Harness != "codex" || lc.Definition != "codex-lb" {
		t.Errorf("harness %q, definition %q; want codex, codex-lb", lc.Harness, lc.Definition)
	}
	if strings.Join(lc.Tags, ",") != "org:bb,runtime:codex" {
		t.Errorf("tags %v", lc.Tags)
	}
	if lc := launchcontext.Of(nil, "thread-server"); lc.Harness != "" || lc.Tags != nil {
		t.Errorf("a launch without a snapshot has context %+v", lc)
	}
}
