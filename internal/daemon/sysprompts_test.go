package daemon

import (
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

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

	s.pushCaptured(t.Context(), with, endpoints, []promptcapture.Captured{{
		Key:  promptcapture.Key{Harness: "codex", Version: "0.175.0", Model: "gpt-example"},
		Text: "You are Codex.",
	}})
	pushed := func() bool {
		fake.Lock()
		defer fake.Unlock()
		return len(fake.Calls) == 1
	}
	deadline := time.Now().Add(5 * time.Second)
	for !pushed() {
		if time.Now().After(deadline) {
			t.Fatal("the captured prompt was not pushed")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
