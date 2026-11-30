package config_test

import (
	"path/filepath"
	"testing"

	"github.com/tarik02-org/agx/internal/config"
)

func TestMCPSkillRules(t *testing.T) {
	dir := t.TempDir()
	work := mkdir(t, filepath.Join(dir, "work"))
	root := fragment(t, dir, `mcp:
  hub: {url: https://hub.example/mcp, auth: none, skills: true}
  plain: {url: https://plain.example/mcp, auth: none}
harnesses:
  codex-lb:
    base: codex
    remove: {skills: [hub/*]}
  claude-copy:
    base: claude
    mcp_skills: materialize
scopes:
  - add: {mcp: [hub, plain]}
  - directory: work
    remove: {skills: [hub/lint]}
  - directory: work
    harnesses: [pi]
    add: {skills: [hub/lint]}
`)
	c := load(t, root)
	selected := func(harness, name string) bool {
		t.Helper()
		snapshot, err := c.Resolve(work, harness)
		if err != nil {
			t.Fatal(err)
		}
		ok, _ := snapshot.MCPSkillSelected("hub", name)
		return ok
	}
	if !selected("codex", "review") || selected("codex", "lint") {
		t.Fatal("codex: selecting hub selects its skills, and the directory rule removes lint")
	}
	if !selected("pi", "lint") {
		t.Fatal("pi: the harness-scoped rule adds lint back")
	}
	if selected("codex-lb", "review") {
		t.Fatal("codex-lb: the harness's own rule removes every hub skill")
	}
	for harness, want := range map[string]string{
		"codex": config.MCPSkillsMaterialize, "pi": config.MCPSkillsMaterialize, "codex-lb": config.MCPSkillsMaterialize,
		"claude": config.MCPSkillsNative, "acp": config.MCPSkillsNative, "claude-copy": config.MCPSkillsMaterialize,
		"": "",
	} {
		snapshot, err := c.Resolve(work, harness)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot.MCPSkillsMode != want {
			t.Fatalf("%s: mode %q, want %q", harness, snapshot.MCPSkillsMode, want)
		}
		servers := snapshot.MCPSkillServers()
		if materialized := len(servers) == 1 &&
			servers[0] == "hub"; materialized != (want == config.MCPSkillsMaterialize) {
			t.Fatalf("%s: servers %v", harness, servers)
		}
	}
}

func TestMCPSkillReferences(t *testing.T) {
	dir := t.TempDir()
	for name, tc := range map[string]struct{ yaml, want string }{
		"server without skills": {
			"mcp:\n  plain: {url: https://plain.example/mcp, auth: none}\nscopes:\n  - add: {skills: [plain/review]}\n",
			"does not serve skills to agx",
		},
		"bad name": {
			"mcp:\n  hub: {url: https://hub.example/mcp, auth: none, skills: true}\nscopes:\n  - add: {skills: [hub/Review]}\n",
			"is not a skill name",
		},
		"bad mode": {"harnesses:\n  x: {base: codex, mcp_skills: sometimes}\n", "must be one of native, materialize, none"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := config.Load(fragment(t, filepath.Join(dir, name), tc.yaml), config.Options{
				Builtins: builtins, Cache: filepath.Join(dir, "cache"),
			})
			wantError(t, err, tc.want)
		})
	}
}
