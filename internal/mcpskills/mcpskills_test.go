package mcpskills_test

import (
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/launchcontext"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/mcpskills/mcpskillstest"
)

func review() mcpskillstest.Skill {
	return mcpskillstest.Skill{
		Dir: "team/review", Name: "review", Description: "Review a change.",
		Files: map[string]string{
			"SKILL.md": mcpskillstest.Document(
				"review",
				"Review a change.",
				"Follow references/checklist.md.",
			),
			"references/checklist.md": "- tests\n",
		},
	}
}

func deploy() mcpskillstest.Skill {
	return mcpskillstest.Skill{
		Dir: "deploy", Name: "deploy", Description: "Deploy.",
		Files: map[string]string{"SKILL.md": mcpskillstest.Document("deploy", "Deploy.", "Run make deploy.")},
	}
}

func TestFetch(t *testing.T) {
	for _, json := range []bool{false, true} {
		fake := mcpskillstest.New(review(), deploy())
		fake.JSON = json
		server := httptest.NewServer(fake)
		skills, err := mcpskills.Fetch(t.Context(), server.Client(), server.URL)
		server.Close()
		if err != nil {
			t.Fatal(err)
		}
		if len(skills) != 2 || skills[0].Name != "review" || skills[1].Name != "deploy" {
			t.Fatalf("skills = %+v", skills)
		}
		files := map[string]string{}
		for _, f := range skills[0].Files {
			files[f.Path] = string(f.Content)
		}
		if files["references/checklist.md"] != "- tests\n" || !strings.Contains(files["SKILL.md"], "name: review") {
			t.Fatalf("files = %v", files)
		}
	}
}

func TestFetchRefuses(t *testing.T) {
	outside := deploy()
	outside.Files["../escape.md"] = "x"
	misnamed := deploy()
	misnamed.Name = "other"
	corrupt := deploy()
	corrupt.Corrupt = true
	for name, tc := range map[string]struct {
		skill   mcpskillstest.Skill
		missing bool
		want    string
	}{
		"no extension": {skill: deploy(), missing: true},
		"outside":      {skill: outside, want: "outside the skill"},
		"misnamed":     {skill: misnamed, want: "last segment of its URI"},
		"corrupt":      {skill: corrupt, want: "digest"},
	} {
		t.Run(name, func(t *testing.T) {
			fake := mcpskillstest.New(tc.skill)
			fake.NoExtension = tc.missing
			server := httptest.NewServer(fake)
			defer server.Close()
			_, err := mcpskills.Fetch(t.Context(), server.Client(), server.URL)
			if tc.missing && !errors.Is(err, mcpskills.ErrNotServed) ||
				!tc.missing && (err == nil || !strings.Contains(err.Error(), tc.want)) {
				t.Fatalf("err = %v", err)
			}
		})
	}
}

func TestFetchDynamicSkillGetsItsDocument(t *testing.T) {
	skill := review()
	skill.Dynamic = true
	server := httptest.NewServer(mcpskillstest.New(skill))
	defer server.Close()
	skills, err := mcpskills.Fetch(t.Context(), server.Client(), server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(skills[0].Files) != 1 || skills[0].Files[0].Path != "SKILL.md" {
		t.Fatalf("files = %+v", skills[0].Files)
	}
}

func TestStoreKeepsLastSkillsAfterAFailure(t *testing.T) {
	store := mcpskills.NewStore(t.TempDir())
	definition := config.MCPServer{URL: "https://hub.example/mcp", Skills: true}
	if _, ok := store.Load("hub", definition); ok {
		t.Fatal("entry before any fetch")
	}
	skills := []mcpskills.Skill{{
		Name: "deploy", Description: "Deploy.", URI: "skill://deploy/SKILL.md",
		Files: []mcpskills.File{{Path: "SKILL.md", Content: []byte("body")}},
	}}
	now := time.Now()
	if _, err := store.Save("hub", definition, skills, nil, false, now); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save(
		"hub",
		definition,
		nil,
		errors.New("needs a login"),
		true,
		now.Add(time.Minute),
	); err != nil {
		t.Fatal(err)
	}
	entry, ok := store.Load("hub", definition)
	if !ok || entry.Error != "needs a login" || !entry.NeedsLogin || len(entry.Skills) != 1 ||
		!entry.Fetched.Equal(now) {
		t.Fatalf("entry = %+v", entry)
	}
	if b, err := os.ReadFile(
		filepath.Join(store.Tree(entry.Skills[0]), "SKILL.md"),
	); err != nil ||
		string(b) != "body" {
		t.Fatalf("SKILL.md = %q, %v", b, err)
	}
	definition.URL = "https://other.example/mcp"
	if _, ok := store.Load("hub", definition); ok {
		t.Fatal("an edited definition kept the entry")
	}
}

func TestChoose(t *testing.T) {
	dir := t.TempDir()
	local := filepath.Join(dir, "deploy")
	if err := os.MkdirAll(local, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(local, "SKILL.md"),
		[]byte(mcpskillstest.Document("deploy", "Local.", "")),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "agx.yaml")
	if err := os.WriteFile(root, []byte("fragments: [main.yaml]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "main.yaml"), []byte(`
skills:
  deploy: {path: ./deploy}
mcp:
  hub: {url: https://hub.example/mcp, auth: none, skills: true}
  other: {url: https://other.example/mcp, auth: none, skills: true}
scopes:
  - add: {skills: [deploy], mcp: [hub, other]}
  - directory: `+dir+`
    remove: {skills: [hub/lint]}
`), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := config.Load(root, config.Options{
		Builtins: config.Builtins{Harnesses: map[string][]string{"codex": nil}},
		Cache:    filepath.Join(dir, "cache"),
	})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := c.Resolve(dir, "codex")
	if err != nil {
		t.Fatal(err)
	}
	store := mcpskills.NewStore(t.TempDir())
	entries := map[config.ID]mcpskills.Entry{}
	for server, names := range map[config.ID][]string{"hub": {"deploy", "lint", "review"}, "other": {"review"}} {
		skills := []mcpskills.Skill{}
		for _, name := range names {
			skills = append(skills, mcpskills.Skill{
				Name:        name,
				Description: "x",
				URI:         "skill://" + name + "/SKILL.md",
				Files: []mcpskills.File{
					{Path: "SKILL.md", Content: []byte(mcpskillstest.Document(name, string(server), ""))},
				},
			})
		}
		entries[server], err = store.Save(server, c.MCP[server], skills, nil, false, time.Now())
		if err != nil {
			t.Fatal(err)
		}
	}
	got := map[config.ID]string{}
	for _, choice := range mcpskills.Choose(snapshot, entries) {
		got[choice.ID] = map[bool]string{true: "selected", false: "dropped"}[choice.Selected]
		if choice.Shadowed != "" {
			got[choice.ID] = "shadowed by " + string(choice.Shadowed)
		}
	}
	want := map[config.ID]string{
		"hub/deploy":   "shadowed by deploy",
		"hub/lint":     "dropped",
		"hub/review":   "selected",
		"other/review": "shadowed by hub/review",
	}
	if len(got) != len(want) {
		t.Fatalf("choices = %v", got)
	}
	for id, state := range want {
		if got[id] != state {
			t.Fatalf("choices = %v", got)
		}
	}
	with := mcpskills.With(snapshot, store, mcpskills.Choose(snapshot, entries))
	skill := with.Config.Skills["hub/review"]
	if skill.MCP != "hub" || with.SkillHashes["hub/review"] == "" || snapshot.Config.Skills["hub/review"].Path != "" {
		t.Fatalf("skill = %+v", skill)
	}
	if !contains(with.Config.SelectableSkills(), "hub/review") || contains(c.SelectableSkills(), "hub/review") {
		t.Fatal("selectable skills")
	}
}

func contains(ids []config.ID, id config.ID) bool {
	for _, other := range ids {
		if other == id {
			return true
		}
	}
	return false
}

// Listen follows a subscriptions/listen stream of a 2026-07-28 server and the GET stream of an
// earlier one, reports the notifications that may change skills, and returns once the server
// ends the stream.
func TestListen(t *testing.T) {
	for _, sessionless := range []bool{false, true} {
		fake := mcpskillstest.New(deploy())
		fake.Sessionless = sessionless
		server := httptest.NewServer(fake)
		opened := make(chan struct{})
		changes := make(chan struct{}, 8)
		done := make(chan error, 1)
		go func() {
			done <- mcpskills.Listener{
				Opened:  func() { close(opened) },
				Changed: func() { changes <- struct{}{} },
			}.Listen(t.Context(), server.Client(), server.URL)
		}()
		<-opened
		fake.Notify("notifications/tools/list_changed", map[string]any{})
		fake.Notify("notifications/resources/updated", map[string]any{"uri": "file:///other"})
		fake.Notify("notifications/skills/list_changed", map[string]any{})
		fake.Notify("notifications/resources/updated", map[string]any{"uri": "skill://deploy/SKILL.md"})
		fake.Notify("notifications/resources/list_changed", map[string]any{})
		fake.Notify("notifications/resources/updated", map[string]any{"uri": "skill://index.json"})
		for range 3 {
			select {
			case <-changes:
			case <-time.After(5 * time.Second):
				t.Fatalf("sessionless %v: a change was not reported", sessionless)
			}
		}
		fake.Drop()
		if err := <-done; err != nil {
			t.Fatalf("sessionless %v: %v", sessionless, err)
		}
		if len(changes) != 0 {
			t.Fatalf("sessionless %v: %d unrelated notifications reported", sessionless, len(changes))
		}
		server.Close()
	}
}

func TestListenRefusesAServerWithoutTheExtension(t *testing.T) {
	fake := mcpskillstest.New(deploy())
	fake.NoExtension = true
	server := httptest.NewServer(fake)
	defer server.Close()
	err := mcpskills.Listener{Opened: func() {}, Changed: func() {}}.Listen(t.Context(), server.Client(), server.URL)
	if !errors.Is(err, mcpskills.ErrNotServed) {
		t.Fatalf("err = %v", err)
	}
}

// A server sending context keeps an entry per context, without the session, which only names a
// launch; one sending none keeps the entry of its definition as configured. Entries of contexts
// no launch fetched for a month go, with the skill directories only they named.
func TestStoreKeepsContextsApart(t *testing.T) {
	plain := config.MCPServer{Transport: "http", URL: "https://plain.example/mcp", Skills: true}
	hub := config.MCPServer{
		Transport: "http", URL: "https://hub.example/mcp", Skills: true,
		Context: config.MCPContext{Cwd: true, Session: true, Tags: true},
	}
	c := &config.Config{MCP: map[config.ID]config.MCPServer{"plain": plain, "hub": hub}}
	in := func(directory string, tags ...string) *config.Snapshot {
		return &config.Snapshot{Config: c, Directory: directory, Tags: tags}
	}
	sent := func(snapshot *config.Snapshot, launch string) config.MCPServer {
		return launchcontext.Headers(hub, snapshot.Directory, launchcontext.Of(snapshot, launch))
	}

	if got := mcpskills.Definition(in("/work/a"), "plain"); config.Digest(got) != config.Digest(plain) {
		t.Fatalf("a server without context is kept under %+v", got)
	}
	a, b, tagged := in("/work/a"), in("/work/b"), in("/work/a", "team:web")
	if config.Digest(mcpskills.Sent(hub, sent(a, "launch-1"))) != config.Digest(mcpskills.Definition(a, "hub")) ||
		config.Digest(mcpskills.Sent(hub, sent(a, "launch-2"))) != config.Digest(mcpskills.Definition(a, "hub")) {
		t.Fatal("launches in one context, or the CLI reading it, key it apart")
	}

	cache := t.TempDir()
	store := mcpskills.NewStore(cache)
	skill := func(name string) []mcpskills.Skill {
		return []mcpskills.Skill{{
			Name: name, URI: "skill://" + name + "/SKILL.md",
			Files: []mcpskills.File{{Path: "SKILL.md", Content: []byte(name)}},
		}}
	}
	now := time.Now()
	for _, save := range []struct {
		snapshot *config.Snapshot
		name     string
	}{{a, "review"}, {b, "deploy"}} {
		if _, err := store.Save(
			"hub",
			mcpskills.Sent(hub, sent(save.snapshot, "launch")),
			skill(save.name),
			nil,
			false,
			now,
		); err != nil {
			t.Fatal(err)
		}
	}
	for snapshot, want := range map[*config.Snapshot]string{a: "review", b: "deploy", tagged: ""} {
		entry, _ := store.Load("hub", mcpskills.Definition(snapshot, "hub"))
		got := ""
		for _, skill := range entry.Skills {
			got += skill.Name
		}
		if got != want {
			t.Errorf("%s %v: skills %q, want %q", snapshot.Directory, snapshot.Tags, got, want)
		}
	}

	old := now.Add(-31 * 24 * time.Hour)
	for _, sub := range []string{"servers", "trees"} {
		files, _ := os.ReadDir(filepath.Join(cache, "mcp-skills", sub))
		for _, file := range files {
			if err := os.Chtimes(filepath.Join(cache, "mcp-skills", sub, file.Name()), old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := store.Save("hub", mcpskills.Definition(a, "hub"), skill("review"), nil, false, now); err != nil {
		t.Fatal(err)
	}
	store.RemoveUnused(now)
	if _, ok := store.Load("hub", mcpskills.Definition(b, "hub")); ok {
		t.Error("the entry of a context unused for a month was kept")
	}
	entry, ok := store.Load("hub", mcpskills.Definition(a, "hub"))
	if !ok {
		t.Fatal("the entry of a context in use was removed")
	}
	trees, _ := os.ReadDir(filepath.Join(cache, "mcp-skills", "trees"))
	if len(trees) != 1 || trees[0].Name() != entry.Skills[0].Tree {
		t.Errorf("trees %v, want only %s", trees, entry.Skills[0].Tree)
	}
}
