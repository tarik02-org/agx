package mcpsysprompts_test

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpskills/mcpskillstest"
	"github.com/tarik02-org/agx/internal/mcpsysprompts"
	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// served is what agx hub serves at agx-hub://system-prompts.
const served = `{"edits":[
 {"id":"lean","name":"Lean","target":"base","mode":"patch","text":"",
  "patch":[{"op":"remove_section","heading":"# Personality"}],"order":5,"on_miss":"skip"},
 {"id":"tone","name":"Tone","target":"host","mode":"append","text":"Be brief.","patch":[],"order":0,"on_miss":"warn"},
 {"id":"broken","name":"Broken","target":"base","mode":"patch","text":"","patch":[{"op":"regex"}],"order":0,"on_miss":"warn"}
]}`

func hub(t *testing.T) (*mcpskillstest.Server, *httptest.Server) {
	t.Helper()
	server := mcpskillstest.New()
	server.NoExtension = true
	server.SystemPrompts = served
	upstream := httptest.NewServer(server)
	t.Cleanup(upstream.Close)
	return server, upstream
}

func TestFetchReadsTheServedEdits(t *testing.T) {
	_, upstream := hub(t)
	edits, err := mcpsysprompts.Fetch(t.Context(), upstream.Client(), upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(edits) != 2 || edits[0].ID != "lean" || edits[0].OnMiss != sysprompt.OnMissSkip ||
		edits[1].Target != sysprompt.TargetHost || edits[1].Text != "Be brief." {
		t.Fatalf("edits %+v; the broken edit is left out", edits)
	}
}

func TestPushSendsTheCapturedPrompt(t *testing.T) {
	server, upstream := hub(t)
	captured := promptcapture.Captured{
		Key:  promptcapture.Key{Harness: "claude", Version: "2.1.353", Model: promptcapture.DefaultModel},
		Sent: "claude-example",
		Text: "You are an agent.",
	}
	if err := mcpsysprompts.Push(t.Context(), upstream.Client(), upstream.URL, captured); err != nil {
		t.Fatal(err)
	}
	if len(server.Calls) != 1 {
		t.Fatalf("calls %v", server.Calls)
	}
	var args map[string]string
	_ = json.Unmarshal(server.Calls[0], &args)
	want := map[string]string{
		"harness": "claude-code", "version": "2.1.353", "model": "claude-example", "text": "You are an agent.",
	}
	for k, v := range want {
		if args[k] != v {
			t.Fatalf("arguments %v, want %v", args, want)
		}
	}
}

func TestWithSelectsServedEditsUnderTheirServer(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "agx.yaml"), []byte(`fragments: [main.yaml]`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "main.yaml"), []byte(`mcp:
  hub: {url: https://hub.example.com/mcp, auth: none, system_prompts: true}
system_prompts:
  own: {text: Own.}
scopes:
  - add: {mcp: [hub], system_prompts: [own]}
`), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := config.Load(filepath.Join(dir, "agx.yaml"), config.Options{Cache: filepath.Join(dir, "cache")})
	if err != nil {
		t.Fatal(err)
	}
	s, err := c.Resolve(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	edits, err := mcpsysprompts.Parse([]byte(served))
	if err != nil {
		t.Fatal(err)
	}
	with := mcpsysprompts.With(s, map[config.ID]mcpsysprompts.Entry{"hub": {Server: "hub", Edits: edits}})
	if with.ID != s.ID {
		t.Fatal("served edits changed the snapshot ID")
	}
	got, err := with.SystemPromptEdits()
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]sysprompt.Edit{}
	for _, e := range got {
		ids[e.ID] = e
	}
	if len(ids) != 3 || ids["hub/lean"].Order != 5 || ids["hub/tone"].Target != sysprompt.TargetHost ||
		ids["own"].Text != "Own." {
		t.Fatalf("edits %+v", got)
	}
	if again, _ := s.SystemPromptEdits(); len(again) != 1 {
		t.Fatalf("the original snapshot changed: %+v", again)
	}
}

func TestStoreKeepsLastSuccessOnError(t *testing.T) {
	store := mcpsysprompts.NewStore(t.TempDir())
	def := config.MCPServer{Transport: "http", URL: "https://hub.example.com/mcp", SystemPrompts: true}
	now := time.Now()
	edits := []mcpsysprompts.Served{{ID: "tone", Target: sysprompt.TargetHost, Mode: sysprompt.ModeAppend, Text: "Hi."}}
	if _, err := store.Save("hub", def, edits, nil, false, now); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save("hub", def, nil, errors.New("offline"), true, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	entry, ok := store.Load("hub", def)
	if !ok || len(entry.Edits) != 1 || entry.Error != "offline" || !entry.NeedsLogin {
		t.Fatalf("entry %+v", entry)
	}
}
