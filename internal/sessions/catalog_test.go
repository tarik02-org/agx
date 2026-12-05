package sessions

import (
	"path/filepath"
	"slices"
	"testing"

	"github.com/tarik02-org/agx/internal/adapters"
)

func TestSearch(t *testing.T) {
	entries := []Entry{
		{
			Session: adapters.Session{ID: "1", Title: "Fix flaky login test", Directory: "/work/app"},
			Builtin: "codex",
			Harness: "codex",
		},
		{
			Session: adapters.Session{ID: "2", Message: "Write release notes", Directory: "/work/lib"},
			Builtin: "pi",
			Harness: "pi",
		},
		{
			Session: adapters.Session{ID: "3", Title: "login page", Directory: "/work/flaky"},
			Builtin: "claude",
			Harness: "claude-x",
		},
	}
	for _, tt := range []struct {
		query string
		want  []string
	}{
		{"", []string{"1", "2", "3"}},
		{"flaky login", []string{"1", "3"}},
		{"release", []string{"2"}},
		{"claude-x", []string{"3"}},
		{"zzzqqq", []string{}},
	} {
		got := []string{}
		for _, e := range Search(entries, tt.query) {
			got = append(got, e.ID)
		}
		slices.Sort(got)
		if !slices.Equal(got, tt.want) {
			t.Errorf("Search(%q) = %v, want %v", tt.query, got, tt.want)
		}
	}
}

func TestWithin(t *testing.T) {
	root := filepath.Join(t.TempDir(), "work")
	entries := []Entry{
		{Session: adapters.Session{ID: "here", Directory: root}},
		{Session: adapters.Session{ID: "below", Directory: filepath.Join(root, "sub")}},
		{Session: adapters.Session{ID: "sibling", Directory: root + "-other"}},
	}
	got := []string{}
	for _, e := range Within(entries, root) {
		got = append(got, e.ID)
	}
	if !slices.Equal(got, []string{"here", "below"}) {
		t.Fatalf("Within = %v", got)
	}
}
