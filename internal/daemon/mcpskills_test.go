package daemon

import (
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpskills/mcpskillstest"
)

// A launch of a harness that materializes MCP skills gets those of its selected servers through
// its own endpoints, beside its configured skills, and the cache serves the launches after it.
func TestLaunchGetsMCPSkills(t *testing.T) {
	fake := mcpskillstest.New(
		mcpskillstest.Skill{
			Dir: "review", Name: "review", Description: "Review a change.",
			Files: map[string]string{
				"SKILL.md": mcpskillstest.Document("review", "Review a change.", "See notes.md."),
				"notes.md": "Check the tests.\n",
			},
		},
		mcpskillstest.Skill{
			Dir: "alpha", Name: "alpha", Description: "Served alpha.",
			Files: map[string]string{"SKILL.md": mcpskillstest.Document("alpha", "Served alpha.", "")},
		},
	)
	remote := httptest.NewServer(fake)
	t.Cleanup(remote.Close)
	s, dir := editorServer(t, fmt.Sprintf(`mcp:
  hub: {url: '%s', auth: none, skills: true}
skills:
  alpha: {path: ./skills/alpha}
scopes:
  - add: {mcp: [hub], skills: [alpha]}
`, remote.URL))
	s.builtins = config.Builtins{
		Harnesses: map[string][]string{"codex": nil, "claude": nil},
		MCPSkills: map[string]string{"claude": config.MCPSkillsNative},
	}
	s.changed, s.clients, s.launches, s.ctx = &notifier{}, newClientPool(), map[string]*launch{}, t.Context()
	t.Cleanup(s.clients.closeAll)
	c, err := s.reload()
	if err != nil {
		t.Fatal(err)
	}

	native, err := c.Resolve(dir, "claude")
	if err != nil {
		t.Fatal(err)
	}
	endpoints, _ := s.endpoints(t.Context(), "native", native, nil, dir)
	t.Cleanup(func() { closeEndpoints(endpoints) })
	if got := s.withMCPSkills(
		t.Context(),
		t.Context(),
		native,
		endpoints,
		true,
	); got != native ||
		fake.Lists.Load() != 0 {
		t.Fatal("a harness loading MCP skills itself got them from agx")
	}

	snapshot, err := c.Resolve(dir, "codex")
	if err != nil {
		t.Fatal(err)
	}
	endpoints, _ = s.endpoints(t.Context(), "launch", snapshot, nil, dir)
	t.Cleanup(func() { closeEndpoints(endpoints) })
	got := s.withMCPSkills(t.Context(), t.Context(), snapshot, endpoints, true)
	content, err := got.Content()
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, skill := range content.Skills {
		ids = append(ids, skill.ID)
	}
	// The configured alpha shadows the served one.
	if strings.Join(ids, " ") != "alpha hub/review" || got.ID != snapshot.ID {
		t.Fatalf("skills = %v", ids)
	}
	artifacts, err := adapters.Launch{Snapshot: got, Cache: s.paths.Cache}.Materialize()
	if err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(artifacts, "plugin", "skills", "review", "notes.md")); err != nil ||
		string(b) != "Check the tests.\n" {
		t.Fatalf("notes.md = %q, %v", b, err)
	}

	lists := fake.Lists.Load()
	s.withMCPSkills(t.Context(), t.Context(), snapshot, endpoints, true)
	if fake.Lists.Load() != lists {
		t.Fatal("fresh skills come from the cache")
	}
}
