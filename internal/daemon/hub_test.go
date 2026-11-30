package daemon

import (
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/tarik02-org/agx/internal/config"
)

func TestHubHeaders(t *testing.T) {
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
	server := config.MCPServer{
		Transport: "http",
		URL:       "https://hub.example/mcp",
		Headers:   map[string]config.Value{"X-Team": {Literal: "platform"}},
	}

	definition, _ := mcpDefinition(server, directory, "launch-1")
	if len(definition.Headers) != 1 {
		t.Fatalf("a server that is not a hub got headers %v", definition.Headers)
	}

	server.Hub = true
	definition, _ = mcpDefinition(server, directory, "launch-1")
	if got, want := definition.Headers[hubPathHeader].Literal, encodeURIComponent(directory); got != want {
		t.Errorf("path header %q, want %q", got, want)
	}
	if got := definition.Headers[hubSessionHeader].Literal; got != "launch-1" {
		t.Errorf("session header %q", got)
	}
	if _, ok := definition.Headers[hubGitRemoteHeader]; ok {
		t.Error("a repository without remotes sent a remote header")
	}
	if len(server.Headers) != 1 {
		t.Errorf("the configured headers changed: %v", server.Headers)
	}

	git("remote", "add", "fork", "git@example.com:me/fork.git")
	definition, _ = mcpDefinition(server, directory, "launch-1")
	if got := definition.Headers[hubGitRemoteHeader].Literal; got != "git%40example.com%3Ame%2Ffork.git" {
		t.Errorf("first remote header %q", got)
	}
	git("remote", "add", "origin", "https://user:token@example.com/team/project.git")
	definition, _ = mcpDefinition(server, directory, "launch-1")
	if got := definition.Headers[hubGitRemoteHeader].Literal; got != "https%3A%2F%2Fexample.com%2Fteam%2Fproject.git" {
		t.Errorf("origin header %q", got)
	}
	if got := definition.Headers["X-Team"].Literal; got != "platform" {
		t.Errorf("configured header %q", got)
	}
}

func TestEncodeURIComponent(t *testing.T) {
	for in, want := range map[string]string{
		"/home/me/my project": "%2Fhome%2Fme%2Fmy%20project",
		"a-b_c.d!e~f*g'h(i)j": "a-b_c.d!e~f*g'h(i)j",
		"ü,+&=?#":             "%C3%BC%2C%2B%26%3D%3F%23",
	} {
		if got := encodeURIComponent(in); got != want {
			t.Errorf("encodeURIComponent(%q) = %q, want %q", in, got, want)
		}
	}
}
