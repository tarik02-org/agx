package config_test

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

func TestSystemPromptsLoadAndSelect(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "tone.md"), "Be terse.")
	root := fragment(t, dir, `system_prompts:
  lean-codex:
    target: base
    mode: patch
    patch:
      - { op: remove_section, heading: "# Personality" }
      - { op: replace, match: "warm", with: "plain", all: true }
      - { op: insert_after, anchor: "# Tools", text: "\nUse rg." }
    order: 5
    on_miss: skip
  tone:
    path: ./tone.md
  host-note:
    target: host
    mode: prepend
    text: Host first.
scopes:
  - add:
      system_prompts: [lean-codex, tone]
harnesses:
  codex:
    add:
      system_prompts:
        - id: inline-replace
          mode: replace
          text: Whole prompt.
    remove:
      system_prompts: [tone]
`)
	c := load(t, root)
	if got := c.SystemPrompts["tone"]; got.Target != sysprompt.TargetBase || got.Mode != sysprompt.ModeAppend ||
		got.OnMiss != sysprompt.OnMissWarn {
		t.Fatalf("defaults: %+v", got)
	}

	s, err := c.Resolve(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	edits, err := s.SystemPromptEdits()
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, e := range edits {
		ids = append(ids, e.ID)
	}
	if strings.Join(ids, ",") != "lean-codex,tone" {
		t.Fatalf("edits without a harness: %v", ids)
	}
	for _, e := range edits {
		if e.ID == "tone" && e.Text != "Be terse." {
			t.Fatalf("a file's text is read: %+v", e)
		}
		if e.ID == "lean-codex" && (len(e.Patch) != 3 || e.Order != 5 || e.OnMiss != sysprompt.OnMissSkip) {
			t.Fatalf("patch: %+v", e)
		}
	}

	codex, err := c.Resolve(dir, "codex")
	if err != nil {
		t.Fatal(err)
	}
	edits, err = codex.SystemPromptEdits()
	if err != nil {
		t.Fatal(err)
	}
	ids = ids[:0]
	for _, e := range edits {
		ids = append(ids, e.ID)
	}
	if strings.Join(ids, ",") != "inline-replace,lean-codex" {
		t.Fatalf("the harness adds and removes edits: %v", ids)
	}
	if codex.ID == s.ID {
		t.Fatal("edits are part of the snapshot")
	}
	for _, trace := range codex.Traces {
		if trace.Resource.ID == "lean-codex" && trace.Order != 5 {
			t.Fatalf("explain shows the order: %+v", trace)
		}
	}
}

func TestSystemPromptTextIsSnapshotContent(t *testing.T) {
	dir := t.TempDir()
	file := write(t, filepath.Join(dir, "tone.md"), "Be terse.")
	root := fragment(t, dir, "system_prompts:\n  tone: {path: ./tone.md}\nscopes:\n  - add: {system_prompts: [tone]}\n")
	before, err := load(t, root).Resolve(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	write(t, file, "Be brief.")
	after, err := load(t, root).Resolve(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	if before.ID == after.ID {
		t.Fatal("a changed file changes the snapshot")
	}
	write(t, file, "Changed again.")
	if _, err := after.SystemPromptEdits(); err == nil {
		t.Fatal("a file changed since resolution fails")
	}
}

func TestSystemPromptValidation(t *testing.T) {
	for _, c := range []struct{ name, yaml, want string }{
		{"patch without operations", "system_prompts:\n  x: {mode: patch}\n", "patch"},
		{
			"text for a patch",
			"system_prompts:\n  x: {mode: patch, text: hi, patch: [{op: replace, match: a, with: b}]}\n",
			"",
		},
		{"append without text", "system_prompts:\n  x: {mode: append}\n", ""},
		{
			"operation missing its anchor",
			"system_prompts:\n  x: {mode: patch, patch: [{op: insert_after, anchor: \"\", text: b}]}\n",
			"",
		},
		{
			"heading that is not a heading",
			"system_prompts:\n  x: {mode: patch, patch: [{op: remove_section, heading: Personality}]}\n",
			"",
		},
		{"unknown target", "system_prompts:\n  x: {target: model, text: hi}\n", ""},
		{"system_prompts on a stdio server", "mcp:\n  local: {command: [server], system_prompts: true}\n", ""},
		{"unknown selected edit", "scopes:\n  - add: {system_prompts: [missing]}\n", "unknown system prompt"},
		{"inline edit without an id", "scopes:\n  - add: {system_prompts: [{text: hi}]}\n", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			root := fragment(t, dir, c.yaml)
			_, err := config.Load(root, config.Options{Builtins: builtins, Cache: filepath.Join(dir, "cache")})
			if err == nil {
				t.Fatal("loaded")
			}
			if c.want != "" && !strings.Contains(err.Error(), c.want) {
				t.Fatalf("error %v, want %q", err, c.want)
			}
		})
	}
}

func TestMCPSystemPromptServers(t *testing.T) {
	dir := t.TempDir()
	root := fragment(t, dir, `mcp:
  hub: {url: https://hub.example.com/mcp, auth: none, system_prompts: true}
  other: {url: https://other.example.com/mcp, auth: none}
scopes:
  - add: {mcp: [hub, other]}
`)
	s, err := load(t, root).Resolve(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := s.MCPSystemPromptServers(); len(got) != 1 || got[0] != "hub" {
		t.Fatalf("servers: %v", got)
	}
}
