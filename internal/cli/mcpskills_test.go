package cli

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/tarik02-org/agx/internal/adapters/builtin"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpskills"
)

// agx skill list and agx doctor read the entry of the harness they are given, as a launch of it
// keeps; without one, a server keeping skills per harness is reported as such.
func TestMCPSkillsReadPerHarness(t *testing.T) {
	root, fragment := writeConfig(t, t.TempDir(), "")
	if err := os.WriteFile(fragment, []byte(`mcp:
  hub:
    url: https://hub.example/mcp
    auth: none
    skills: true
    context: {harness: true, session: true}
harnesses:
  codex-lb: {base: codex}
`), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := config.Load(root, config.Options{Builtins: builtin.Registry().Builtins(nil)})
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	cache := t.TempDir()
	launched, err := c.Resolve(directory, "codex-lb")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mcpskills.NewStore(cache).Save("hub", mcpskills.Definition(launched, "hub"), []mcpskills.Skill{{
		Name: "deploy", URI: "skill://deploy/SKILL.md",
		Files: []mcpskills.File{{Path: "SKILL.md", Content: []byte("deploy")}},
	}}, nil, false, time.Now()); err != nil {
		t.Fatal(err)
	}

	listed := func(harness string) string {
		_, rows, _ := skillRows(c, cache, directory, harness)
		lines := []string{}
		for _, row := range rows {
			lines = append(lines, strings.Join(row, " "))
		}
		return strings.Join(lines, "\n")
	}
	if got := listed("codex-lb"); !strings.Contains(got, "hub/deploy") {
		t.Errorf("list for the launched harness:\n%s", got)
	}
	if got := listed("codex"); !strings.Contains(got, "not fetched yet") {
		t.Errorf("list for another harness:\n%s", got)
	}
	if got := listed(""); !strings.Contains(got, "pass --harness") {
		t.Errorf("list without a harness:\n%s", got)
	}

	checked := func(harness string) check {
		rows := mcpSkillChecks(c, cache, directory, harness)
		if len(rows) != 1 {
			t.Fatalf("rows %+v", rows)
		}
		return rows[0]
	}
	if row := checked("codex-lb"); row.Status != checkPass || !strings.HasPrefix(row.Detail, "1 skill") {
		t.Errorf("doctor for the launched harness: %+v", row)
	}
	if row := checked(""); row.Status != checkWarn || !strings.Contains(row.Hint, "--harness") {
		t.Errorf("doctor without a harness: %+v", row)
	}
}
