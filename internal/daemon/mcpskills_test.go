package daemon

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/daemon/mcpserved"
	"github.com/tarik02-org/agx/internal/launchcontext"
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
	s.changed, s.clients, s.launches, s.ctx = &notifier{}, mcpclient.NewPool(), map[string]*launch{}, t.Context()
	t.Cleanup(s.clients.CloseAll)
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
	if got := s.served.With(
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
	got := s.served.With(t.Context(), t.Context(), snapshot, endpoints, true)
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
	s.served.With(t.Context(), t.Context(), snapshot, endpoints, true)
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
			endpoints, _ := s.endpoints(t.Context(), "launch", snapshot, nil, dir)
			t.Cleanup(func() { closeEndpoints(endpoints) })
			launched := s.served.With(t.Context(), t.Context(), snapshot, endpoints, true)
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
					Snapshot: s.served.With(t.Context(), t.Context(), snapshot, nil, false),
					Cache:    s.paths.Cache,
				}.Materialize()
				if err != nil {
					t.Fatal(err)
				}
				return dir
			}
			first := artifacts()

			s.served.Sync()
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
			s.served.Sync()
			eventually(t, "the stream opens", func() bool { return fake.Streams() == 1 })

			lists := fake.Lists.Load()
			fake.SetSkills(review, deploy)
			fake.Notify("notifications/resources/list_changed", map[string]any{})
			fake.Notify("notifications/resources/updated", map[string]any{"uri": "skill://index.json"})
			eventually(t, "the skills are fetched again", func() bool { return served() == 2 })
			time.Sleep(4 * mcpserved.Settle)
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
			s.served.Sync()
			eventually(t, "the stream closes", func() bool { return fake.Streams() == 0 })
		})
	}
}

// A server sending context may serve each directory its own skills: launches in one directory
// share its entry, fetch and watch whatever their sessions, and those in another get their own.
func TestMCPSkillsPerLaunchContext(t *testing.T) {
	skill := func(name string) mcpskillstest.Skill {
		return mcpskillstest.Skill{
			Dir: name, Name: name, Description: "Served " + name + ".",
			Files: map[string]string{"SKILL.md": mcpskillstest.Document(name, "Served "+name+".", "")},
		}
	}
	front, back := mcpskillstest.New(skill("review")), mcpskillstest.New(skill("deploy"))
	var s *Server
	var dir string
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cwd, _ := url.PathUnescape(r.Header.Get(launchcontext.CwdHeader))
		if cwd == filepath.Join(dir, "front") {
			front.ServeHTTP(w, r)
		} else {
			back.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(remote.Close)
	s, dir = editorServer(t, fmt.Sprintf(`mcp:
  hub: {url: '%s', auth: none, skills: true, context: {cwd: true, session: true}}
scopes:
  - add: {mcp: [hub]}
`, remote.URL))
	s.builtins = config.Builtins{Harnesses: map[string][]string{"codex": nil}}
	s.changed, s.clients, s.launches, s.ctx = &notifier{}, mcpclient.NewPool(), map[string]*launch{}, t.Context()
	t.Cleanup(s.clients.CloseAll)
	t.Cleanup(s.served.Stop)
	c, err := s.reload()
	if err != nil {
		t.Fatal(err)
	}
	launchIn := func(id, directory string) *launch {
		t.Helper()
		writeFile(t, filepath.Join(dir, directory, ".keep"), "")
		snapshot, err := c.Resolve(filepath.Join(dir, directory), "codex")
		if err != nil {
			t.Fatal(err)
		}
		endpoints, _ := s.endpoints(t.Context(), id, snapshot, nil, snapshot.Directory)
		t.Cleanup(func() { closeEndpoints(endpoints) })
		return &launch{
			view:      &v1.Launch{Id: id, State: v1.Launch_STATE_RUNNING},
			ctx:       t.Context(),
			endpoints: endpoints,
			snapshot:  s.served.With(t.Context(), t.Context(), snapshot, endpoints, true),
		}
	}
	served := func(snapshot *config.Snapshot) string {
		t.Helper()
		content, err := snapshot.Content()
		if err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, skill := range content.Skills {
			ids = append(ids, skill.ID)
		}
		return strings.Join(ids, " ")
	}

	first := launchIn("front-1", "front")
	if got := served(first.snapshot); got != "hub/review" {
		t.Fatalf("the front launch got %q", got)
	}
	other := launchIn("back-1", "back")
	if got := served(other.snapshot); got != "hub/deploy" {
		t.Fatalf("the back launch got %q, the front directory's skills leaked", got)
	}
	lists := front.Lists.Load()
	second := launchIn("front-2", "front")
	if got := served(second.snapshot); got != "hub/review" || front.Lists.Load() != lists {
		t.Fatalf("a second launch in the front directory got %q, fetching again: %v", got, front.Lists.Load() != lists)
	}
	// What a launch materializes is what the cache-only reads, as of the CLI, find.
	backSnapshot, err := c.Resolve(filepath.Join(dir, "back"), "codex")
	if err != nil {
		t.Fatal(err)
	}
	if got := served(s.served.With(t.Context(), t.Context(), backSnapshot, nil, false)); got != "hub/deploy" {
		t.Fatalf("the cache read for the back directory gives %q", got)
	}

	s.mu.Lock()
	for _, l := range []*launch{first, other, second} {
		s.launches[l.view.Id] = l
	}
	s.mu.Unlock()
	s.served.Sync()
	eventually(t, "a stream opens per directory", func() bool { return front.Streams() == 1 && back.Streams() == 1 })
	watches := s.served.Watches()
	if watches != 2 {
		t.Fatalf("%d watches for two directories", watches)
	}
	back.SetSkills(skill("deploy"), skill("release"))
	back.Notify("notifications/resources/list_changed", map[string]any{})
	eventually(t, "the back directory's skills are fetched again", func() bool {
		return served(s.served.With(t.Context(), t.Context(), backSnapshot, nil, false)) == "hub/deploy hub/release"
	})
	frontSnapshot, err := c.Resolve(filepath.Join(dir, "front"), "codex")
	if err != nil {
		t.Fatal(err)
	}
	if got := served(s.served.With(t.Context(), t.Context(), frontSnapshot, nil, false)); got != "hub/review" {
		t.Fatalf("a change in the back directory reached the front one: %q", got)
	}
}

func TestMCPInstructionsPerContextAndWatch(t *testing.T) {
	front := mcpskillstest.New()
	front.NoExtension = true
	front.SetInstructions("truncated front")
	front.SetFullInstructions("full front instructions")
	back := mcpskillstest.New()
	back.NoExtension = true
	back.SetInstructions("truncated back")
	back.SetFullInstructions("full back instructions")
	var s *Server
	var dir string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cwd, _ := url.PathUnescape(r.Header.Get(launchcontext.CwdHeader))
		switch filepath.Base(cwd) {
		case "front":
			front.ServeHTTP(w, r)
		case "back":
			back.ServeHTTP(w, r)
		default:
			http.Error(w, "unexpected cwd "+cwd, http.StatusBadRequest)
		}
	}))
	t.Cleanup(upstream.Close)

	s, dir = editorServer(t, fmt.Sprintf(`mcp:
  hub:
    url: %s
    auth: none
    instructions:
      order: 100
    context:
      cwd: true
instructions:
  local:
    order: 200
    text: local rules
scopes:
  - add:
      mcp: [hub]
      instructions: [local]
`, upstream.URL))
	s.builtins = config.Builtins{Harnesses: map[string][]string{"codex": nil}}
	s.changed, s.clients, s.launches, s.ctx = &notifier{}, mcpclient.NewPool(), map[string]*launch{}, t.Context()
	t.Cleanup(s.clients.CloseAll)
	t.Cleanup(s.served.Stop)
	c, err := s.reload()
	if err != nil {
		t.Fatal(err)
	}
	launchIn := func(id, directory string) *launch {
		t.Helper()
		writeFile(t, filepath.Join(dir, directory, ".keep"), "")
		snapshot, err := c.Resolve(filepath.Join(dir, directory), "codex")
		if err != nil {
			t.Fatal(err)
		}
		endpoints, _ := s.endpoints(t.Context(), id, snapshot, nil, snapshot.Directory)
		t.Cleanup(func() { closeEndpoints(endpoints) })
		return &launch{
			view:      &v1.Launch{Id: id, State: v1.Launch_STATE_RUNNING},
			ctx:       t.Context(),
			endpoints: endpoints,
			snapshot:  s.served.With(t.Context(), t.Context(), snapshot, endpoints, true),
		}
	}
	textOf := func(snapshot *config.Snapshot) string {
		t.Helper()
		b, err := snapshot.InstructionsContent()
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}

	first := launchIn("front-1", "front")
	if got := textOf(first.snapshot); got != "full front instructions\n\nlocal rules\n\n" {
		t.Fatalf("front launch instructions = %q", got)
	}
	if !first.endpoints["hub"].InstructionsDelivered() {
		t.Fatal("front endpoint did not mark instructions delivered")
	}
	other := launchIn("back-1", "back")
	if got := textOf(other.snapshot); got != "full back instructions\n\nlocal rules\n\n" {
		t.Fatalf("back launch instructions = %q, front context leaked", got)
	}

	// Harness initialize through the launch endpoint has instructions stripped.
	client, closeClient := mcpclient.HTTPClient(first.endpoints["hub"])
	defer closeClient()
	result, err := mcpskills.Initialize(t.Context(), client, mcpclient.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(result), "instructions") {
		t.Fatalf("harness initialize still contained instructions: %s", result)
	}

	// Watching notifications works even when skills: false (instructions-only server).
	s.mu.Lock()
	s.launches[first.view.Id] = first
	s.launches[other.view.Id] = other
	s.mu.Unlock()
	s.served.Sync()
	eventually(t, "instruction watches open per directory", func() bool {
		return front.Streams() == 1 && back.Streams() == 1
	})
	back.SetFullInstructions("updated back instructions")
	back.Notify("notifications/resources/list_changed", map[string]any{})
	backSnapshot, err := c.Resolve(filepath.Join(dir, "back"), "codex")
	if err != nil {
		t.Fatal(err)
	}
	eventually(t, "back instructions refetched on change", func() bool {
		return textOf(s.served.With(t.Context(), t.Context(), backSnapshot, nil, false)) ==
			"updated back instructions\n\nlocal rules\n\n"
	})
	frontSnapshot, err := c.Resolve(filepath.Join(dir, "front"), "codex")
	if err != nil {
		t.Fatal(err)
	}
	if got := textOf(
		s.served.With(t.Context(), t.Context(), frontSnapshot, nil, false),
	); got != "full front instructions\n\nlocal rules\n\n" {
		t.Fatalf("back update leaked into front cache: %q", got)
	}
}
