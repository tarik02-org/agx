package launchcontext

import (
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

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
	launch := Context{
		ID:         "launch-1",
		Harness:    "codex",
		Definition: "codex-lb",
		Tags:       []string{"org:bb", "path:a,b c/ü"},
	}

	definition := Headers(server, directory, launch)
	if len(definition.Headers) != 1 {
		t.Fatalf("a server without context got headers %v", definition.Headers)
	}

	server.Context = config.MCPContext{Launch: true}
	definition = Headers(server, directory, launch)
	if got := definition.Headers[LaunchHeader].Literal; got != "launch-1" || len(definition.Headers) != 2 {
		t.Errorf("launch only: headers %v", definition.Headers)
	}

	server.Context = config.MCPContext{Cwd: true, GitRemote: true, Launch: true, Harness: true, Tags: true}
	definition = Headers(server, directory, launch)
	cwd := definition.Headers[CwdHeader].Literal
	if decoded, err := url.PathUnescape(cwd); err != nil || decoded != directory {
		t.Errorf("cwd header %q decodes to %q, %v", cwd, decoded, err)
	}
	if got := definition.Headers[GitRemoteHeader].Literal; got != "https:%2F%2Fexample.com%2Fteam%2Fproject.git" {
		t.Errorf("origin header %q", got)
	}
	if got := definition.Headers[HarnessHeader].Literal; got != "codex" {
		t.Errorf("harness header %q", got)
	}
	if got := definition.Headers[HarnessDefinitionHeader].Literal; got != "codex-lb" {
		t.Errorf("harness definition header %q", got)
	}
	tags := definition.Headers[TagsHeader].Literal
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
	definition = Headers(server, directory, Context{})
	if got := definition.Headers[GitRemoteHeader].Literal; got != "git@example.com:me%2Ffork.git" {
		t.Errorf("first remote header %q", got)
	}
	for _, header := range []string{LaunchHeader, HarnessHeader, HarnessDefinitionHeader, TagsHeader} {
		if _, ok := definition.Headers[header]; ok {
			t.Errorf("a call outside a launch, without tags, sent %s", header)
		}
	}

	git("remote", "remove", "fork")
	definition = Headers(server, directory, launch)
	if _, ok := definition.Headers[GitRemoteHeader]; ok {
		t.Error("a repository without remotes sent a remote header")
	}
}

// X-Agx-Harness carries the names agx hub knows harnesses by, Claude Code's differing from agx's.
func TestHarnessHeaderNames(t *testing.T) {
	server := config.MCPServer{
		Transport: "http",
		URL:       "https://context.example/mcp",
		Context:   config.MCPContext{Harness: true},
	}
	for builtin, want := range map[string]string{
		"claude": "claude-code", "codex": "codex", "opencode": "opencode", "pi": "pi", "acp": "acp",
	} {
		definition := Headers(server, "", Context{Harness: builtin, Definition: builtin + "-work"})
		if got := definition.Headers[HarnessHeader].Literal; got != want {
			t.Errorf("%s: harness header %q, want %q", builtin, got, want)
		}
		if got := definition.Headers[HarnessDefinitionHeader].Literal; got != builtin+"-work" {
			t.Errorf("%s: harness definition header %q", builtin, got)
		}
	}
}
