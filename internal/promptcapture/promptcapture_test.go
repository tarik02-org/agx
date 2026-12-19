package promptcapture_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tarik02-org/agx/internal/promptcapture"
)

// The test binary plays the harness when AGX_FAKE_HARNESS names one.
func TestMain(m *testing.M) {
	switch os.Getenv("AGX_FAKE_HARNESS") {
	case "claude":
		os.Exit(fakeClaude())
	case "codex":
		os.Exit(fakeCodex())
	}
	os.Exit(m.Run())
}

const mainPrompt = "You are an interactive agent.\n\n# Tone\nBe concise.\n"

// fakeClaude posts a messages request as Claude Code 2.1 does: billing header, identity line,
// then the main prompt, each a block of its own. It records its arguments and environment.
func fakeClaude() int {
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println("2.1.353 (Claude Code)")
		return 0
	}
	model := "claude-default-model"
	for i, arg := range os.Args {
		if arg == "--model" && i+1 < len(os.Args) {
			model = os.Args[i+1]
		}
	}
	record, _ := json.Marshal(map[string]any{
		"args":   os.Args[1:],
		"key":    os.Getenv("ANTHROPIC_API_KEY"),
		"config": os.Getenv("CLAUDE_CONFIG_DIR"),
		"oauth":  os.Getenv("CLAUDE_CODE_OAUTH_TOKEN"),
		"proxy":  os.Getenv("HTTP_PROXY") + os.Getenv("http_proxy"),
		"bypass": os.Getenv("NO_PROXY"),
	})
	_ = os.WriteFile(os.Getenv("AGX_FAKE_RECORD"), record, 0o600)
	body, _ := json.Marshal(map[string]any{
		"model": model,
		"system": []map[string]any{
			{"type": "text", "text": "x-anthropic-billing-header: cc_version=2.1.353;"},
			{"type": "text", "text": "You are Claude Code, Anthropic's official CLI for Claude."},
			{"type": "text", "text": mainPrompt, "cache_control": map[string]string{"type": "ephemeral"}},
		},
		"messages": []any{},
	})
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		os.Getenv("ANTHROPIC_BASE_URL")+"/v1/messages?beta=true",
		bytes.NewReader(body),
	)
	if err != nil {
		return 2
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 3
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		return 4
	}
	return 1
}

func fakeCodex() int {
	if len(os.Args) < 3 || os.Args[1] != "debug" || os.Args[2] != "models" {
		return 2
	}
	fmt.Print(`{"models":[` +
		`{"slug":"gpt-example","model_messages":{"instructions_template":"You are Codex.\n\n# Personality\nWarm.\n"},"base_instructions":"Legacy."},` +
		`{"slug":"gpt-legacy","base_instructions":"Legacy only."}]}`)
	return 0
}

func fake(t *testing.T, harness string) (promptcapture.Run, string) {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	record := t.TempDir() + "/record.json"
	env := append(os.Environ(), "AGX_FAKE_HARNESS="+harness, "AGX_FAKE_RECORD="+record,
		"ANTHROPIC_API_KEY=real-key", "CLAUDE_CODE_OAUTH_TOKEN=real-token",
		// An unreachable proxy the capture must not use for its local stub.
		"HTTP_PROXY=http://127.0.0.1:1", "http_proxy=http://127.0.0.1:1")
	return promptcapture.Run{Executable: executable, Env: env}, record
}

func TestClaudeCapturesTheMainBlock(t *testing.T) {
	run, record := fake(t, "claude")
	captured, err := promptcapture.Claude(t.Context(), run, "claude-example")
	if err != nil {
		t.Fatal(err)
	}
	if captured.Text != mainPrompt || captured.Sent != "claude-example" {
		t.Fatalf("captured %+v", captured)
	}
	b, err := os.ReadFile(record)
	if err != nil {
		t.Fatal(err)
	}
	var ran struct {
		Args               []string
		Key, Config, OAuth string
		Proxy, Bypass      string
	}
	_ = json.Unmarshal(b, &ran)
	if !slices.Contains(ran.Args, "--exclude-dynamic-system-prompt-sections") ||
		!slices.Contains(ran.Args, "-p") || !slices.Contains(ran.Args, "claude-example") {
		t.Fatalf("arguments %v", ran.Args)
	}
	if ran.Proxy != "" || !strings.Contains(ran.Bypass, "127.0.0.1") {
		t.Fatalf("the capture reaches its stub through a proxy: %+v", ran)
	}
	if ran.Key != "dummy" || ran.OAuth != "" || ran.Config == "" {
		t.Fatalf("the capture runs without the user's credentials or configuration: %+v", ran)
	}
	if _, err := os.Stat(ran.Config); !os.IsNotExist(err) {
		t.Fatalf("the capture's configuration directory is removed: %v", err)
	}
}

func TestClaudeDefaultModelPassesNoModel(t *testing.T) {
	run, record := fake(t, "claude")
	captured, err := promptcapture.Claude(t.Context(), run, promptcapture.DefaultModel)
	if err != nil {
		t.Fatal(err)
	}
	if captured.Sent != "claude-default-model" {
		t.Fatalf("captured %+v", captured)
	}
	b, _ := os.ReadFile(record)
	if strings.Contains(string(b), "--model") {
		t.Fatalf("passed a model: %s", b)
	}
}

func TestClaudeRequestWithStringSystem(t *testing.T) {
	captured, err := promptcapture.ClaudeRequest([]byte(`{"model":"m","system":"Whole prompt."}`))
	if err != nil || captured.Text != "Whole prompt." {
		t.Fatalf("captured %+v, %v", captured, err)
	}
}

func TestCodexReadsTheModelCatalog(t *testing.T) {
	run, _ := fake(t, "codex")
	text, err := promptcapture.Codex(t.Context(), run, "gpt-example", "")
	if err != nil || text != "You are Codex.\n\n# Personality\nWarm.\n" {
		t.Fatalf("instructions %q, %v", text, err)
	}
	if text, err := promptcapture.Codex(t.Context(), run, "gpt-legacy", ""); err != nil || text != "Legacy only." {
		t.Fatalf("legacy base instructions %q, %v", text, err)
	}
	if _, err := promptcapture.Codex(t.Context(), run, "gpt-missing", ""); err == nil {
		t.Fatal("an unknown model has instructions")
	}
}

func TestVersion(t *testing.T) {
	run, _ := fake(t, "claude")
	version, err := promptcapture.Version(t.Context(), run.Executable, run.Env)
	if err != nil || version != "2.1.353" {
		t.Fatalf("version %q, %v", version, err)
	}
}

func TestStore(t *testing.T) {
	store := promptcapture.NewStore(t.TempDir())
	key := promptcapture.Key{Harness: "claude", Version: "2.1.353", Model: promptcapture.DefaultModel}
	if _, ok := store.Load(key, 0); ok {
		t.Fatal("empty store has a prompt")
	}
	if err := store.Save(promptcapture.Captured{Key: key, Text: "Prompt.", Captured: time.Now()}); err != nil {
		t.Fatal(err)
	}
	if c, ok := store.Load(key, 0); !ok || c.Text != "Prompt." {
		t.Fatalf("loaded %+v", c)
	}
	other := key
	other.Version = "2.1.354"
	if _, ok := store.Load(other, 0); ok {
		t.Fatal("another version shares the prompt")
	}
	if got := store.List("claude"); len(got) != 1 {
		t.Fatalf("listed %+v", got)
	}
}

// catalog is `codex debug models` output whose template has a personality section.
const catalog = `{"models":[{"slug":"gpt-example","model_messages":{` +
	`"instructions_template":"You are Codex.\n\n# Personality\nWarm.\n\n## Tone\nKind.\n\n# Tools\nUse rg.\n",` +
	`"instructions_variables":{"personality_default":"ignored"}}}]}`

func TestCodexInstructionsFollowThePersonality(t *testing.T) {
	text, err := promptcapture.CodexInstructions([]byte(catalog), "gpt-example", "")
	if err != nil || text != "You are Codex.\n\n# Personality\nWarm.\n\n## Tone\nKind.\n\n# Tools\nUse rg.\n" {
		t.Fatalf("default personality %q, %v", text, err)
	}
	text, err = promptcapture.CodexInstructions([]byte(catalog), "gpt-example", "none")
	if err != nil || text != "You are Codex.\n\n# Tools\nUse rg.\n" {
		t.Fatalf("personality none %q, %v", text, err)
	}
	text, _ = promptcapture.CodexInstructions([]byte(catalog), "gpt-example", "pragmatic")
	if !strings.Contains(text, "# Personality") {
		t.Fatalf("personality pragmatic %q", text)
	}
}

func TestStoreFailuresAndAge(t *testing.T) {
	store := promptcapture.NewStore(t.TempDir())
	key := promptcapture.Key{Harness: "codex", Version: "0.175.0", Model: "gpt-example", Context: "home"}
	now := time.Now()
	if err := store.SaveFailure(key, errors.New("no catalog"), now); err != nil {
		t.Fatal(err)
	}
	if reason, ok := store.Failed(key, now.Add(time.Minute)); !ok || reason != "no catalog" {
		t.Fatalf("failure %q, %v", reason, ok)
	}
	if _, ok := store.Failed(key, now.Add(11*time.Minute)); ok {
		t.Fatal("an old failure holds captures back")
	}
	if err := store.Save(promptcapture.Captured{Key: key, Text: "P.", Captured: now.Add(-25 * time.Hour)}); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Failed(key, now); ok {
		t.Fatal("a capture keeps the failure")
	}
	if _, ok := store.Load(key, 24*time.Hour); ok {
		t.Fatal("an entry older than its age limit loads")
	}
	if err := store.MarkPushed(key, "hub"); err != nil {
		t.Fatal(err)
	}
	if c, _ := store.Load(key, 0); !slices.Equal(c.Pushed, []string{"hub"}) {
		t.Fatalf("pushed %v", c.Pushed)
	}
}
