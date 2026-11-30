package daemon

import (
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpskills"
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

// While a launch materializes a server's skills, the daemon follows the server's notifications
// through the launch's endpoint: a burst of them fetches the skills once, a dropped stream opens
// again and fetches what changed meanwhile, and the stream closes once no launch uses the server.
func TestMCPSkillsFollowChanges(t *testing.T) {
	for _, sessionless := range []bool{false, true} {
		t.Run(fmt.Sprintf("sessionless=%v", sessionless), func(t *testing.T) {
			review := mcpskillstest.Skill{
				Dir: "review", Name: "review", Description: "Review a change.",
				Files: map[string]string{"SKILL.md": mcpskillstest.Document("review", "Review a change.", "")},
			}
			deploy := mcpskillstest.Skill{
				Dir: "deploy", Name: "deploy", Description: "Deploy.",
				Files: map[string]string{"SKILL.md": mcpskillstest.Document("deploy", "Deploy.", "")},
			}
			fake := mcpskillstest.New(review)
			fake.Sessionless = sessionless
			remote := httptest.NewServer(fake)
			t.Cleanup(remote.Close)
			s, dir := editorServer(t, fmt.Sprintf(`mcp:
  hub: {url: '%s', auth: none, skills: true}
scopes:
  - add: {mcp: [hub]}
`, remote.URL))
			s.builtins = config.Builtins{Harnesses: map[string][]string{"codex": nil}}
			s.changed, s.clients, s.launches, s.ctx = &notifier{}, newClientPool(), map[string]*launch{}, t.Context()
			t.Cleanup(s.clients.closeAll)
			t.Cleanup(s.stopSkillWatches)
			c, err := s.reload()
			if err != nil {
				t.Fatal(err)
			}
			snapshot, err := c.Resolve(dir, "codex")
			if err != nil {
				t.Fatal(err)
			}
			endpoints, _ := s.endpoints(t.Context(), "launch", snapshot, nil, dir)
			t.Cleanup(func() { closeEndpoints(endpoints) })
			launched := s.withMCPSkills(t.Context(), t.Context(), snapshot, endpoints, true)
			store := mcpskills.NewStore(s.paths.Cache)
			served := func() int {
				entry, _ := store.Load("hub", c.MCP["hub"])
				return len(entry.Skills)
			}
			if served() != 1 {
				t.Fatal("the launch's first fetch failed")
			}
			artifacts := func() string {
				t.Helper()
				dir, err := adapters.Launch{
					Snapshot: s.withMCPSkills(t.Context(), t.Context(), snapshot, nil, false),
					Cache:    s.paths.Cache,
				}.Materialize()
				if err != nil {
					t.Fatal(err)
				}
				return dir
			}
			first := artifacts()

			s.syncSkillWatches()
			if fake.Streams() != 0 {
				t.Fatal("a stream opened for a server no launch uses")
			}
			l := &launch{
				view:      &v1.Launch{Id: "launch", State: v1.Launch_STATE_RUNNING},
				ctx:       t.Context(),
				endpoints: endpoints,
				snapshot:  launched,
			}
			s.mu.Lock()
			s.launches["launch"] = l
			s.mu.Unlock()
			s.syncSkillWatches()
			eventually(t, "the stream opens", func() bool { return fake.Streams() == 1 })

			lists := fake.Lists.Load()
			fake.SetSkills(review, deploy)
			fake.Notify("notifications/resources/list_changed", map[string]any{})
			fake.Notify("notifications/resources/updated", map[string]any{"uri": "skill://index.json"})
			eventually(t, "the skills are fetched again", func() bool { return served() == 2 })
			time.Sleep(4 * mcpSkillsSettle)
			// One fetch of two skills lists two pages.
			if n := fake.Lists.Load() - lists; n != 2 {
				t.Fatalf("%d skills/list requests after a burst of notifications, want one fetch's 2", n)
			}

			fake.SetSkills(review)
			fake.Drop()
			eventually(t, "the stream opens again", func() bool { return fake.Streams() == 1 })
			eventually(t, "a change while it was down is fetched", func() bool { return served() == 1 })
			// Content seen before reuses its skill directory and its harness copy.
			trees, _ := os.ReadDir(filepath.Join(s.paths.Cache, "mcp-skills", "trees"))
			if len(trees) != 2 || artifacts() != first {
				t.Fatalf("%d skill directories, artifacts %s then %s", len(trees), first, artifacts())
			}

			s.mu.Lock()
			l.view.State = v1.Launch_STATE_FINISHED
			s.mu.Unlock()
			s.syncSkillWatches()
			eventually(t, "the stream closes", func() bool { return fake.Streams() == 0 })
		})
	}
}
