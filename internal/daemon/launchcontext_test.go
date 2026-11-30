package daemon

import (
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/adapters/builtin"
	"github.com/tarik02-org/agx/internal/config"
)

func TestContextHeaders(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "my project ü")
	git := func(args ...string) {
		t.Helper()
		if out, err := exec.CommandContext(t.Context(), "git", append([]string{"-C", directory}, args...)...).
			CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	if out, err := exec.CommandContext(t.Context(), "git", "init", "-q", directory).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	git("remote", "add", "fork", "git@example.com:me/fork.git")
	git("remote", "add", "origin", "https://user:token@example.com/team/project.git")
	server := config.MCPServer{
		Transport: "http",
		URL:       "https://context.example/mcp",
		Headers:   map[string]config.Value{"X-Team": {Literal: "platform"}},
	}
	launch := launchContext{
		id:          "launch-1",
		harness:     "codex",
		harnessName: "codex-lb",
		tags:        []string{"org:bb", "path:a,b c/ü"},
	}

	definition, _ := mcpDefinition(server, directory, launch)
	if len(definition.Headers) != 1 {
		t.Fatalf("a server without context got headers %v", definition.Headers)
	}

	server.Context = config.MCPContext{Session: true}
	definition, _ = mcpDefinition(server, directory, launch)
	if got := definition.Headers[sessionHeader].Literal; got != "launch-1" || len(definition.Headers) != 2 {
		t.Errorf("session only: headers %v", definition.Headers)
	}

	server.Context = config.MCPContext{Cwd: true, GitRemote: true, Session: true, Harness: true, Tags: true}
	definition, _ = mcpDefinition(server, directory, launch)
	cwd := definition.Headers[cwdHeader].Literal
	if decoded, err := url.PathUnescape(cwd); err != nil || decoded != directory {
		t.Errorf("cwd header %q decodes to %q, %v", cwd, decoded, err)
	}
	if got := definition.Headers[gitRemoteHeader].Literal; got != "https:%2F%2Fexample.com%2Fteam%2Fproject.git" {
		t.Errorf("origin header %q", got)
	}
	if got := definition.Headers[harnessHeader].Literal; got != "codex" {
		t.Errorf("harness header %q", got)
	}
	if got := definition.Headers[harnessNameHeader].Literal; got != "codex-lb" {
		t.Errorf("harness name header %q", got)
	}
	tags := definition.Headers[tagsHeader].Literal
	if tags != "org:bb,path:a%2Cb%20c%2F%C3%BC" {
		t.Errorf("tags header %q", tags)
	}
	for _, value := range []string{cwd, tags} {
		if strings.ContainsFunc(value, func(r rune) bool { return r < 0x21 || r > 0x7e }) {
			t.Errorf("header value %q is not printable ASCII", value)
		}
	}
	if got := definition.Headers["X-Team"].Literal; got != "platform" {
		t.Errorf("configured header %q", got)
	}
	if len(server.Headers) != 1 {
		t.Errorf("the configured headers changed: %v", server.Headers)
	}

	git("remote", "remove", "origin")
	definition, _ = mcpDefinition(server, directory, launchContext{})
	if got := definition.Headers[gitRemoteHeader].Literal; got != "git@example.com:me%2Ffork.git" {
		t.Errorf("first remote header %q", got)
	}
	for _, header := range []string{sessionHeader, harnessHeader, harnessNameHeader, tagsHeader} {
		if _, ok := definition.Headers[header]; ok {
			t.Errorf("a call outside a launch, without tags, sent %s", header)
		}
	}

	git("remote", "remove", "fork")
	definition, _ = mcpDefinition(server, directory, launch)
	if _, ok := definition.Headers[gitRemoteHeader]; ok {
		t.Error("a repository without remotes sent a remote header")
	}
}

func TestSnapshotContext(t *testing.T) {
	s, dir := editorServer(t, `scopes:
  - directory: work
    tags: ["org:bb"]
  - directory: work
    harnesses: [codex]
    tags: ["runtime:codex"]
harnesses:
  codex-lb:
    base: codex
`)
	writeFile(t, filepath.Join(dir, "work", ".keep"), "")
	s.builtins = builtin.Registry().Builtins(nil)
	c, err := s.reload()
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := c.Resolve(filepath.Join(dir, "work"), "codex-lb")
	if err != nil {
		t.Fatal(err)
	}
	lc := snapshotContext(snapshot, "launch-1")
	if lc.harness != "codex" || lc.harnessName != "codex-lb" {
		t.Errorf("harness %q, name %q; want codex, codex-lb", lc.harness, lc.harnessName)
	}
	if strings.Join(lc.tags, ",") != "org:bb,runtime:codex" {
		t.Errorf("tags %v", lc.tags)
	}
	if lc := snapshotContext(nil, "thread-server"); lc.harness != "" || lc.tags != nil {
		t.Errorf("a launch without a snapshot has context %+v", lc)
	}
}
