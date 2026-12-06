package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/platform"
)

const scriptingConfig = `
instructions:
  conventions:
    text: Use pnpm.
mcp:
  fs:
    command: [npx, server-filesystem]
secrets:
  token:
    kind: keychain
harnesses:
  codex-work:
    base: codex
`

// document is any line agx writes to stdout in JSON mode.
type document struct {
	Version int             `json:"version"`
	Data    json.RawMessage `json:"data"`
	Message string          `json:"message"`
}

// runJSON runs agx with args and checks that stdout holds JSON documents only, each versioned
// and carrying either data or an error.
func runJSON(t *testing.T, args ...string) (int, []document) {
	t.Helper()
	var out bytes.Buffer
	code := run(append([]string{"agx"}, args...), &out)
	if out.Len() == 0 {
		t.Fatalf("agx %q exited %d without output", args, code)
	}
	docs := []document{}
	for line := range strings.Lines(out.String()) {
		var d document
		decoder := json.NewDecoder(strings.NewReader(line))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&d); err != nil {
			t.Fatalf("agx %q wrote a line that is not a document: %v\n%s", args, err, line)
		}
		if (d.Data != nil) == (d.Message != "") || d.Data != nil && d.Version != 1 ||
			d.Message != "" && d.Version != 0 {
			t.Fatalf("agx %q wrote a malformed document: %s", args, line)
		}
		docs = append(docs, d)
	}
	return code, docs
}

// okJSON runs agx in JSON mode and decodes its single data document into into.
func okJSON(t *testing.T, into any, args ...string) {
	t.Helper()
	code, docs := runJSON(t, append([]string{"--json"}, args...)...)
	if code != 0 || len(docs) != 1 || docs[0].Data == nil {
		t.Fatalf("agx %q exited %d: %+v", args, code, docs)
	}
	if into != nil {
		if err := json.Unmarshal(docs[0].Data, into); err != nil {
			t.Fatal(err)
		}
	}
}

// failJSON runs agx in JSON mode and checks its error document and exit status.
func failJSON(t *testing.T, status int, args ...string) document {
	t.Helper()
	got, docs := runJSON(t, args...)
	if got != status || len(docs) != 1 || docs[0].Message == "" {
		b, _ := json.Marshal(docs)
		t.Fatalf("agx %q exited %d with %s, want exit %d and a message", args, got, b, status)
	}
	return docs[0]
}

type editDocument = edits

func TestJSONEdits(t *testing.T) {
	path := isolate(t, scriptingConfig)
	work := t.TempDir()
	t.Chdir(work)

	var added editDocument
	okJSON(t, &added, "mcp", "add", "docs", "https://docs.example/mcp", "--auth", "none")
	if added.Revision != 1 {
		t.Fatalf("revision: %d", added.Revision)
	}
	if len(added.Defined) != 1 || added.Defined[0] != (definitionID{"mcp", "docs"}) ||
		len(added.Enabled) != 1 || added.Scope == nil || added.Scope.Directory != "" ||
		added.NeedsLogin == nil || *added.NeedsLogin {
		t.Fatalf("mcp add = %+v", added)
	}

	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	t.Cleanup(server.Close)
	var registered editDocument
	okJSON(t, &registered, "mcp", "add", "gh", server.URL+"/mcp", "--client-id", "fixture-client", "--define-only")
	if registered.Revision != 2 {
		t.Fatalf("mcp add --client-id: %+v", registered)
	}

	var stdio editDocument
	okJSON(t, &stdio, "mcp", "add", "local", "--define-only", "--", "server", "--flag")
	if len(stdio.Enabled) != 0 || stdio.Scope != nil || len(stdio.Defined) != 1 {
		t.Fatalf("mcp add --define-only = %+v", stdio)
	}

	var used editDocument
	okJSON(t, &used, "use", "local", "--scope", "here", "--harness", "codex")
	if used.Scope == nil || used.Scope.Directory == "" || len(used.Scope.Harnesses) != 1 || used.Revision == 0 {
		t.Fatalf("use = %+v", used)
	}
	var again editDocument
	okJSON(t, &again, "use", "local", "--scope", "here", "--harness", "codex")
	if again.Revision != used.Revision || len(again.Enabled) != 1 {
		t.Fatalf("use without a change = %+v", again)
	}
	var unused editDocument
	okJSON(t, &unused, "unuse", "docs", "--scope", "here")
	if len(unused.Disabled) != 1 || unused.Revision == 0 {
		t.Fatalf("unuse = %+v", unused)
	}

	skills := filepath.Join(work, "skills", "deploy")
	if err := os.MkdirAll(skills, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(skills, "SKILL.md"),
		[]byte("---\nname: deploy\n---\nDeploy.\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	var skill editDocument
	okJSON(t, &skill, "skill", "add", "./skills/deploy")
	if len(skill.Defined) != 1 || skill.Defined[0] != (definitionID{"skills", "deploy"}) {
		t.Fatalf("skill add = %+v", skill)
	}
	var instructions editDocument
	okJSON(t, &instructions, "instructions", "add", "--id", "style", "--text", "Be brief.")
	if len(instructions.Defined) != 1 {
		t.Fatalf("instructions add = %+v", instructions)
	}
	var harness editDocument
	okJSON(t, &harness, "harness", "add", "claude-work", "--base", "claude", "--", "--verbose")
	if len(harness.Defined) != 1 || harness.Defined[0] != (definitionID{"harnesses", "claude-work"}) {
		t.Fatalf("harness add = %+v", harness)
	}

	for _, kind := range []string{"mcp", "skill", "instructions", "harness"} {
		okJSON(t, nil, kind, "list")
	}

	failJSON(t, 1, "mcp", "remove", "local", "--json")
	var removed editDocument
	okJSON(t, &removed, "mcp", "remove", "local", "--force")
	if len(removed.Removed) != 1 || removed.Revision == 0 {
		t.Fatalf("mcp remove = %+v", removed)
	}
	okJSON(t, nil, "skill", "remove", "deploy", "--force")
	okJSON(t, nil, "instructions", "remove", "style", "--force")
	okJSON(t, nil, "harness", "remove", "claude-work")

	failJSON(t, 1, "mcp", "remove", "missing", "--json")
	failJSON(t, 1, "mcp", "add", "docs", "https://other.example/mcp", "--json")
	failJSON(t, 1, "use", "missing", "--json")
	failJSON(t, 1, "harness", "remove", "codex", "--json")
	failJSON(t, 1, "harness", "remove", "pi", "--json")
	// --json never prompts: a missing argument is a usage error.
	failJSON(t, 2, "mcp", "remove", "--json")

	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != scriptingConfig {
		t.Fatalf("configuration after the edits:\n%s", b)
	}
}

func TestJSONValidate(t *testing.T) {
	path := isolate(t, scriptingConfig)
	root := filepath.Join(filepath.Dir(filepath.Dir(path)), "agx.yaml")
	var valid struct {
		Root  string   `json:"root"`
		Files []string `json:"files"`
	}
	okJSON(t, &valid, "config", "validate")
	if code, docs := runJSON(t, "--config", root, "config", "validate", "--json"); code != 0 || len(docs) != 1 {
		t.Fatalf("trailing --json validate exited %d: %+v", code, docs)
	}
	if valid.Root == "" || len(valid.Files) != 2 {
		t.Fatalf("validate = %+v", valid)
	}

	if err := os.WriteFile(
		path,
		[]byte("mcp:\n  fs:\n    url: https://x.example\n    command: [x]\n"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	d := failJSON(t, 1, "config", "validate", "--json")
	if !strings.Contains(d.Message, "main.yaml:4") {
		t.Fatalf("invalid validate = %+v", d.Message)
	}
	// --json before the command works as after it.
	failJSON(t, 1, "--json", "explain")

	d = failJSON(t, 1, "explain", "--json")
	if !strings.Contains(d.Message, "main.yaml:4") {
		t.Fatalf("config error without its source: %+v", d.Message)
	}
	failJSON(t, 1, "mcp", "add", "x", "--json", "--", "y")
}

func TestMissingPaths(t *testing.T) {
	isolate(t, scriptingConfig)
	dir := t.TempDir()
	missing := filepath.Join(dir, "missing.yaml")
	canonical, err := platform.Canonical(missing)
	if err != nil {
		t.Fatal(err)
	}
	// Each explicit root has a state directory of its own.
	state := os.Getenv("AGX_STATE")
	t.Setenv("AGX_STATE", filepath.Join(dir, "missing-state"))
	d := failJSON(t, 1, "--config", missing, "config", "validate", "--json")
	if !strings.Contains(d.Message, canonical+" does not exist") {
		t.Fatalf("missing --config: %s", d.Message)
	}
	// Local configuration needs no YAML files, even for an explicit new root.
	t.Setenv("AGX_STATE", filepath.Join(dir, "created-state"))
	created := filepath.Join(dir, "created.yaml")
	okJSON(t, nil, "--config", created, "instructions", "add", "--id", "x", "--text", "hi")
	if _, err := os.Stat(created); !os.IsNotExist(err) {
		t.Fatalf("created YAML: %v", err)
	}
	okJSON(t, nil, "--config", created, "config", "validate")
	t.Setenv("AGX_STATE", state)
	d = failJSON(t, 1, "explain", filepath.Join(dir, "nope"), "--json")
	if !strings.Contains(d.Message, "does not exist") {
		t.Fatalf("missing directory: %s", d.Message)
	}
}

func TestConfigSchema(t *testing.T) {
	isolate(t, "")
	// The schema goes to standard output as it is, not through the document writer.
	stdout, err := os.Create(filepath.Join(t.TempDir(), "schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	saved := os.Stdout
	os.Stdout = stdout
	code := run([]string{"agx", "config", "schema", "--root"}, io.Discard)
	os.Stdout = saved
	if err := stdout.Close(); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(stdout.Name())
	if err != nil || code != 0 || !strings.Contains(string(b), `"title": "agx root configuration"`) {
		t.Fatalf("config schema --root exited %d: %v\n%s", code, err, b)
	}
	failJSON(t, 2, "config", "schema", "--root", "--package", "--json")
}

func TestJSONCommands(t *testing.T) {
	isolate(t, scriptingConfig)
	t.Chdir(t.TempDir())
	// secret set reads stdin before it reaches the daemon.
	stdin := os.Stdin
	devNull, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	os.Stdin = devNull
	t.Cleanup(func() {
		os.Stdin = stdin
		_ = devNull.Close()
	})

	okJSON(t, nil, "explain", "--harness", "codex-work")
	failJSON(t, 1, "explain", "--harness", "missing", "--json")

	okJSON(t, nil, "install", "--frozen")
	okJSON(t, nil, "update")
	failJSON(t, 1, "update", "missing", "--json")

	var shims struct {
		Directory string `json:"directory"`
		Changes   []struct {
			Name   string `json:"name"`
			Action string `json:"action"`
		} `json:"changes"`
	}
	okJSON(t, &shims, "shims", "install")
	if len(shims.Changes) != 1 || shims.Changes[0].Name != "codex-work" || shims.Changes[0].Action != "created" {
		t.Fatalf("shims install = %+v", shims)
	}
	okJSON(t, nil, "shims", "list")
	okJSON(t, &shims, "shims", "remove")
	if len(shims.Changes) != 1 || shims.Changes[0].Action != "removed" {
		t.Fatalf("shims remove = %+v", shims)
	}

	okJSON(t, nil, "daemon", "stop", "--force")
	t.Setenv("AGX_NO_AUTOSTART", "1")
	// Without a daemon, and with autostart off, daemon-backed commands report it as JSON.
	for _, args := range [][]string{
		{"launch", "list"},
		{"launch", "show", "x"},
		{"launch", "revoke", "x"},
		{"secret", "status"},
		{"secret", "set", "token"},
		{"secret", "logout", "token"},
		{"secret", "login", "token"},
		{"mcp", "tools", "fs"},
	} {
		failJSON(t, 1, append(args, "--json")...)
	}
	var status any = "unset"
	okJSON(t, &status, "daemon", "status")
	if status != nil {
		t.Fatalf("daemon status without a daemon = %+v", status)
	}
	for _, args := range [][]string{{"daemon", "stop"}, {"daemon", "stop", "--force"}} {
		var stopped struct {
			Running *bool `json:"running"`
		}
		okJSON(t, &stopped, args...)
		if stopped.Running == nil || *stopped.Running {
			t.Fatalf("%q without a daemon = %+v", args, stopped)
		}
	}
}

func TestJSONUsageErrors(t *testing.T) {
	isolate(t, scriptingConfig)
	for _, args := range [][]string{
		{"mcp", "list", "--json", "--bogus"},
		{"launch", "show", "--json"},
		{"nonsense", "--json"},
		{"config", "validate", "extra", "--json"},
		{"--color", "bogus", "mcp", "list", "--json"},
		{"--json", "--color", "bogus", "mcp", "list"},
		{"--json", "codex", "exec"},
		{"--json"},
	} {
		failJSON(t, 2, args...)
	}
	// A harness's native --json is not agx's.
	if !wantsJSON([]string{"mcp", "list", "--json"}) || wantsJSON([]string{"x", "--", "--json"}) {
		t.Fatal("wantsJSON misreads the command line")
	}
}

func TestDefinitionLinkWithBrokenConfiguration(t *testing.T) {
	isolate(t, "harnesses: [broken\n")
	var out bytes.Buffer
	// Falling through to the CLI would print agx's version for the harness's --version.
	if code := run([]string{filepath.Join("bin", "codex-work"), "--version"}, &out); code != 1 || out.Len() != 0 {
		t.Fatalf("definition link exited %d with %q", code, out.String())
	}
	if code := run([]string{filepath.Join("bin", "agx-dev"), "--version"}, &out); code != 0 ||
		!strings.Contains(out.String(), "agx") {
		t.Fatalf("renamed agx exited %d with %q", code, out.String())
	}
}
