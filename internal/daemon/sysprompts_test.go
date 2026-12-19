package daemon

import (
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/tarik02-org/agx/internal/adapters"
	codexadapter "github.com/tarik02-org/agx/internal/adapters/codex"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/mcpskills/mcpskillstest"
	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// A launch selecting a server with system_prompts: true gets the edits it serves, read through
// the launch's endpoint, beside its configured ones, and pushes the server what it captures.
func TestLaunchGetsServedSystemPrompts(t *testing.T) {
	fake := mcpskillstest.New()
	fake.NoExtension = true
	fake.SystemPrompts = `{"edits":[{"id":"lean","name":"Lean","target":"base","mode":"patch","text":"",` +
		`"patch":[{"op":"remove_section","heading":"# Personality"}],"order":0,"on_miss":"warn"}]}`
	remote := httptest.NewServer(fake)
	t.Cleanup(remote.Close)
	s, dir := editorServer(t, fmt.Sprintf(`mcp:
  hub: {url: '%s', auth: none, system_prompts: true}
system_prompts:
  own: {text: Own.}
scopes:
  - add: {mcp: [hub], system_prompts: [own]}
`, remote.URL))
	s.builtins = config.Builtins{Harnesses: map[string][]string{"codex": nil}}
	s.changed, s.clients, s.launches, s.ctx = &notifier{}, mcpclient.NewPool(), map[string]*launch{}, t.Context()
	t.Cleanup(s.clients.CloseAll)
	t.Cleanup(s.served.Stop)
	c, err := s.reload()
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := c.Resolve(dir, "codex")
	if err != nil {
		t.Fatal(err)
	}
	endpoints, _ := s.endpoints(t.Context(), "L", snapshot, nil, dir)
	t.Cleanup(func() { closeEndpoints(endpoints) })
	with := s.served.With(t.Context(), t.Context(), snapshot, endpoints, true)
	edits, err := with.SystemPromptEdits()
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]sysprompt.Edit{}
	for _, e := range edits {
		ids[e.ID] = e
	}
	if len(ids) != 2 || ids["hub/lean"].Mode != sysprompt.ModePatch || ids["own"].Text != "Own." {
		t.Fatalf("edits %+v", edits)
	}

	if runtime.GOOS == "windows" {
		return
	}
	// A codex launch selecting the server gives it the cached defaults of codex and its own,
	// which it captures for the purpose, once each.
	codex := filepath.Join(dir, "bin", "codex")
	writeFile(t, codex, `#!/bin/sh
case "$*" in
  --version) echo 'codex-cli 0.175.0' ;;
  *"debug models"*) printf '%s' '{"models":[{"slug":"gpt-example","model_messages":{"instructions_template":"You are Codex."}}]}' ;;
esac
`)
	if err := os.Chmod(codex, 0o755); err != nil {
		t.Fatal(err)
	}
	store := promptcapture.NewStore(s.paths.Cache)
	older := promptcapture.Key{Harness: "codex", Version: "0.170.0", Model: "gpt-example"}
	if err := store.Save(promptcapture.Captured{Key: older, Text: "Older.", Captured: time.Now()}); err != nil {
		t.Fatal(err)
	}
	s.ctx = t.Context()
	adapter := codexadapter.Adapter{}
	launch := adapters.Launch{
		Snapshot: with,
		Cache:    s.paths.Cache,
		Target:   adapters.Target{Executable: codex, Arguments: []string{"-m", "gpt-example"}},
	}
	calls := func() int {
		fake.Lock()
		defer fake.Unlock()
		return len(fake.Calls)
	}
	deadline := time.Now().Add(10 * time.Second)
	s.syncSystemPrompts(with, endpoints, adapter, launch, "")
	for calls() < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("pushed %d prompts", calls())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(store.List("codex")) != 2 {
		t.Fatalf("cached %+v", store.List("codex"))
	}
	for _, c := range store.List("codex") {
		if len(c.Pushed) != 1 {
			t.Fatalf("pushed to %v", c.Pushed)
		}
	}
	s.syncSystemPrompts(with, endpoints, adapter, launch, "")
	time.Sleep(200 * time.Millisecond)
	if calls() != 2 {
		t.Fatalf("pushed again: %d", calls())
	}
}
