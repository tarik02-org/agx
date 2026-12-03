package config_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/config"
)

func writeYAML(t *testing.T, dir, content string) string {
	t.Helper()
	frag := filepath.Join(dir, "agx.d", "main.yaml")
	if err := os.MkdirAll(filepath.Dir(frag), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(frag, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, "agx.yaml")
}

func TestMCPInstructionsValidationAndSelection(t *testing.T) {
	dir := t.TempDir()
	root := writeYAML(t, dir, `mcp:
  hub:
    url: https://hub.example/mcp
    auth: none
    instructions:
      order: 150
instructions:
  early:
    order: 100
    text: early
  late:
    order: 200
    text: late
scopes:
  - add:
      mcp: [hub]
      instructions: [late, early]
`)
	c, err := config.Load(root, config.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if !c.MCP["hub"].Instructions.Enabled || c.MCP["hub"].Instructions.Order != 150 {
		t.Fatalf("MCP instructions = %+v", c.MCP["hub"].Instructions)
	}
	s, err := c.Resolve(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	var order []config.ID
	for _, r := range s.Resources {
		if r.Kind == "instructions" {
			order = append(order, r.ID)
		}
	}
	if got := strings.Join(idStrings(order), ","); got != "early,hub/instructions,late" {
		t.Fatalf("instructions order = %q", got)
	}
	if servers := s.MCPInstructionsServers(); len(servers) != 1 || servers[0] != "hub" {
		t.Fatalf("MCPInstructionsServers = %v", servers)
	}

	// Removing hub/instructions leaves the MCP server selected without its instructions.
	root = writeYAML(t, dir, `mcp:
  hub:
    url: https://hub.example/mcp
    auth: none
    instructions: true
scopes:
  - add:
      mcp: [hub]
  - remove:
      instructions: [hub/instructions]
`)
	c, err = config.Load(root, config.Options{})
	if err != nil {
		t.Fatal(err)
	}
	s, err = c.Resolve(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	if servers := s.MCPInstructionsServers(); len(servers) != 0 {
		t.Fatalf("removed instructions still selected: %v", servers)
	}
}

func TestMCPInstructionsErrors(t *testing.T) {
	opts := config.Options{Cache: t.TempDir()}
	stdio := writeYAML(t, t.TempDir(), `mcp:
  local:
    command: [server]
    instructions: true
`)
	if _, err := config.Load(stdio, opts); err == nil || !strings.Contains(err.Error(), "instructions") {
		t.Fatalf("stdio instructions error = %v", err)
	}

	collision := writeYAML(t, t.TempDir(), `mcp:
  hub:
    url: https://hub.example/mcp
    auth: none
    instructions: true
instructions:
  hub/instructions:
    text: clash
`)
	if _, err := config.Load(collision, opts); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("collision error = %v", err)
	}

	reserved := writeYAML(t, t.TempDir(), `mcp:
  hub:
    url: https://hub.example/mcp
    auth: none
    headers:
      X-Agx-Instructions: full
`)
	if _, err := config.Load(reserved, opts); err == nil || !strings.Contains(err.Error(), "managed by agx") {
		t.Fatalf("reserved header error = %v", err)
	}
}

func idStrings(ids []config.ID) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = string(id)
	}
	return out
}
