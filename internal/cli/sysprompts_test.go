package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestSystemPromptShow(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake harness is a shell script")
	}
	bin := t.TempDir()
	codex := filepath.Join(bin, "codex")
	if err := os.WriteFile(codex, []byte(`#!/bin/sh
case "$*" in
  --version) echo 'codex-cli 0.175.0' ;;
  *"debug models"*) printf '%s' '{"models":[{"slug":"gpt-example","model_messages":{"instructions_template":"You are Codex.\n\n# Personality\nWarm.\n"}}]}' ;;
  *) exit 1 ;;
esac
`), 0o755); err != nil {
		t.Fatal(err)
	}
	isolate(t, `
system_prompts:
  lean:
    mode: patch
    patch:
      - {op: remove_section, heading: "# Personality"}
      - {op: replace, match: absent, with: x}
scopes:
  - add: {system_prompts: [lean]}
harnesses:
  codex: {executable: '`+codex+`'}
`)
	t.Chdir(t.TempDir())
	show := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if code := run(
			append([]string{"agx", "system-prompt", "show", "codex", "--model", "gpt-example"}, args...),
			&out,
		); code != 0 {
			t.Fatalf("agx system-prompt show %q exited %d: %s", args, code, out.String())
		}
		return out.String()
	}
	if got := show(); got != "You are Codex.\n\n# Personality\nWarm.\n" {
		t.Errorf("default %q", got)
	}
	if got := show("--edited"); got != "You are Codex.\n\n" {
		t.Errorf("edited %q", got)
	}
	// The cache answers once the executable no longer can.
	if err := os.WriteFile(codex, []byte("#!/bin/sh\necho 'codex-cli 0.175.0'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := show(); got != "You are Codex.\n\n# Personality\nWarm.\n" {
		t.Errorf("cached default %q", got)
	}
	var out bytes.Buffer
	if code := run(
		[]string{"agx", "system-prompt", "show", "codex", "--model", "gpt-example", "--refresh"},
		&out,
	); code == 0 {
		t.Errorf("--refresh captured again from a harness without a catalog: %s", out.String())
	}
}
