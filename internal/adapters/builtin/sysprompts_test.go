package builtin_test

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/adapters/builtin"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/promptcapture"
)

// Fake harnesses: each reports a version; codex also lists a model catalog.
const (
	fakeClaude = "#!/bin/sh\necho '2.1.353 (Claude Code)'\n"
	fakeCodex  = `#!/bin/sh
case "$*" in
  --version) echo 'codex-cli 0.175.0' ;;
  *"debug models"*) echo "$*" >> "$0.log"; printf '%s' '{"models":[{"slug":"gpt-example","model_messages":{"instructions_template":"You are Codex.\n\n# Personality\nWarm.\n"}},{"slug":"gpt-other","model_messages":{"instructions_template":"You are Other.\n\n# Personality\nCool.\n\n# Tools\nUse rg.\n"}}]}' ;;
  *) exit 1 ;;
esac
`
	fakePi = "#!/bin/sh\necho 1.10.0\n"
)

type promptFixture struct {
	dir, work, cache string
}

// newPromptFixture configures instructions and the system prompt edits yaml selects for every
// harness, which run fake executables.
func newPromptFixture(t *testing.T, edits string) promptFixture {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake harnesses are shell scripts")
	}
	dir := t.TempDir()
	for name, script := range map[string]string{"claude": fakeClaude, "codex": fakeCodex, "pi": fakePi} {
		write(t, filepath.Join(dir, "bin", name), script)
	}
	if err := os.MkdirAll(filepath.Join(dir, "work"), 0o755); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "agx.yaml"), "fragments: [main.yaml]\n")
	write(t, filepath.Join(dir, "main.yaml"), `instructions:
  first: {text: first}
`+edits+`
harnesses:
  claude: {executable: '`+filepath.Join(dir, "bin", "claude")+`'}
  codex: {executable: '`+filepath.Join(dir, "bin", "codex")+`'}
  pi: {executable: '`+filepath.Join(dir, "bin", "pi")+`'}
`)
	return promptFixture{dir: dir, work: filepath.Join(dir, "work"), cache: filepath.Join(dir, "cache")}
}

func (f promptFixture) build(t *testing.T, harness string, native ...string) (adapters.Plan, error) {
	t.Helper()
	c, err := config.Load(
		filepath.Join(f.dir, "agx.yaml"),
		config.Options{Builtins: builtin.Registry().Builtins(nil), Cache: f.cache},
	)
	if err != nil {
		t.Fatal(err)
	}
	s, err := c.Resolve(f.work, harness)
	if err != nil {
		t.Fatal(err)
	}
	h, err := c.Harness(harness)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_HOME", filepath.Join(f.dir, "codex-home"))
	a, _ := builtin.Registry().Launcher(h.Builtin)
	return adapters.Build(
		t.Context(),
		a,
		adapters.Launch{Snapshot: s, Cache: f.cache, ID: "L"},
		h,
		nil,
		nil,
		grant,
		native,
	)
}

// launchFile reads a file of launch L.
func (f promptFixture) launchFile(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(f.cache, "launches", "L", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// after is the argument following flag in args.
func after(args []string, flag string) string {
	if i := slices.Index(args, flag); i >= 0 && i+1 < len(args) {
		return args[i+1]
	}
	return ""
}

const selectAll = `scopes:
  - add:
      instructions: [first]
      system_prompts: [%s]
`

func edits(definitions, selected string) string {
	return "system_prompts:\n" + definitions + strings.Replace(selectAll, "%s", selected, 1)
}

func TestBuildClaudeSystemPrompts(t *testing.T) {
	t.Run("appends join the instructions in the appended file", func(t *testing.T) {
		f := newPromptFixture(t, edits("  note: {text: Base note.}\n", "note"))
		plan, err := f.build(t, "claude", "-p", "hi")
		if err != nil {
			t.Fatal(err)
		}
		if slices.Contains(plan.Arguments, "--system-prompt-file") {
			t.Errorf("appends replaced the prompt: %q", plan.Arguments)
		}
		if got := f.launchFile(t, "append-system-prompt.md"); got != "first\n\nBase note." {
			t.Errorf("appended %q", got)
		}
	})

	t.Run("a patch edits the captured default into a replacement", func(t *testing.T) {
		f := newPromptFixture(t, edits(`  lean:
    mode: patch
    patch: [{op: remove_section, heading: "# Tone"}, {op: replace, match: absent, with: x}]
`, "lean"))
		key := promptcapture.Key{Harness: "claude", Version: "2.1.353", Model: "claude-example"}
		if err := promptcapture.NewStore(f.cache).Save(promptcapture.Captured{
			Key: key, Text: "You are an agent.\n\n# Tone\nBe chatty.\n\n# Tools\nUse them.\n",
		}); err != nil {
			t.Fatal(err)
		}
		plan, err := f.build(t, "claude", "--model", "claude-example", "-p", "hi")
		if err != nil {
			t.Fatal(err)
		}
		path := after(plan.Arguments, "--system-prompt-file")
		if path == "" {
			t.Fatalf("no replacement: %q", plan.Arguments)
		}
		if got := f.launchFile(t, "system-prompt.md"); got != "You are an agent.\n\n# Tools\nUse them.\n" {
			t.Errorf("replacement %q", got)
		}
		if after(plan.Arguments, "--append-system-prompt-file") == "" {
			t.Errorf("instructions still append: %q", plan.Arguments)
		}
		if len(plan.Warnings) != 1 || !strings.Contains(plan.Warnings[0], `"absent"`) {
			t.Errorf("warnings %q", plan.Warnings)
		}
	})

	t.Run("without a default only the appends apply", func(t *testing.T) {
		f := newPromptFixture(t, edits(`  first-line: {mode: prepend, text: First.}
  note: {text: Note.}
`, "first-line, note"))
		// The fake executable answers no messages request, so the capture fails.
		plan, err := f.build(t, "claude", "-p", "hi")
		if err != nil {
			t.Fatal(err)
		}
		if slices.Contains(plan.Arguments, "--system-prompt-file") ||
			f.launchFile(t, "append-system-prompt.md") != "first\n\nNote." {
			t.Errorf("arguments %q", plan.Arguments)
		}
		if len(plan.Warnings) != 1 || !strings.Contains(plan.Warnings[0], "applying only their appends") {
			t.Errorf("warnings %q", plan.Warnings)
		}
	})

	t.Run("stream-json input carries host edits and the base replacement", func(t *testing.T) {
		f := newPromptFixture(t, edits(`  whole: {mode: replace, text: Whole.}
  host: {target: host, mode: append, text: Host note.}
`, "whole, host"))
		plan, err := f.build(t, "claude", "--input-format", "stream-json", "--output-format", "stream-json")
		if err != nil {
			t.Fatal(err)
		}
		if plan.InitializeBaseSystemPrompt != "Whole." || len(plan.HostSystemPrompts) != 1 ||
			plan.HostSystemPrompts[0].ID != "host" || plan.InitializeSystemPrompt != "first" {
			t.Errorf("plan %+v", plan)
		}
	})
}

func TestBuildCodexSystemPrompts(t *testing.T) {
	t.Run("appends join the developer instructions", func(t *testing.T) {
		f := newPromptFixture(t, edits("  note: {text: Base note.}\n", "note"))
		plan, err := f.build(t, "codex", "exec", "hi")
		if err != nil {
			t.Fatal(err)
		}
		if got := after(plan.Arguments, "-c"); got != `developer_instructions="first\n\nBase note."` {
			t.Errorf("arguments %q", plan.Arguments)
		}
	})

	t.Run("a patch captures the model's default from the catalog", func(t *testing.T) {
		f := newPromptFixture(t, edits(`  lean:
    mode: patch
    patch: [{op: remove_section, heading: "# Personality"}]
`, "lean"))
		plan, err := f.build(t, "codex", "-m", "gpt-example", "exec", "hi")
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(f.cache, "launches", "L", "model-instructions.md")
		if !slices.Contains(plan.Arguments, "model_instructions_file='"+path+"'") {
			t.Errorf("arguments %q", plan.Arguments)
		}
		if got := f.launchFile(t, "model-instructions.md"); got != "You are Codex.\n\n" {
			t.Errorf("replacement %q", got)
		}
		cached := promptcapture.NewStore(f.cache).List("codex")
		if len(cached) != 1 || cached[0].Model != "gpt-example" || cached[0].Version != "0.175.0" {
			t.Errorf("cached %+v", cached)
		}
		// The next launch reads the cache.
		if _, err = f.build(t, "codex", "-m", "gpt-example", "exec", "hi"); err != nil {
			t.Fatal(err)
		}
		if runs := f.catalogReads(t); len(runs) != 1 {
			t.Errorf("catalog reads %q", runs)
		}
	})

	t.Run("a resumed session keeps its base prompt", func(t *testing.T) {
		f := newPromptFixture(t, edits("  whole: {mode: replace, text: Whole.}\n", "whole"))
		plan, err := f.build(t, "codex", "resume", "--last")
		if err != nil {
			t.Fatal(err)
		}
		for _, arg := range plan.Arguments {
			if strings.HasPrefix(arg, "model_instructions_file=") {
				t.Errorf("arguments %q", plan.Arguments)
			}
		}
	})
}

func TestBuildPiSystemPrompts(t *testing.T) {
	f := newPromptFixture(t, edits(`  first-line: {mode: prepend, text: First.}
  note: {text: Note.}
  lean: {mode: patch, patch: [{op: replace, match: a, with: b}]}
`, "first-line, note, lean"))
	plan, err := f.build(t, "pi", "-p", "hi")
	if err != nil {
		t.Fatal(err)
	}
	appended := filepath.Join(f.cache, "launches", "L", "append-system-prompt.md")
	extension := filepath.Join(f.cache, "launches", "L", "system-prompt-extension.mjs")
	if !slices.Contains(plan.Arguments, appended) || !slices.Contains(plan.Arguments, extension) {
		t.Errorf("arguments %q", plan.Arguments)
	}
	if got := f.launchFile(t, "system-prompt-extension.mjs"); !strings.Contains(got, `"First."`) ||
		!strings.Contains(got, "before_agent_start") {
		t.Errorf("extension %q", got)
	}
	if len(plan.Warnings) != 1 || !strings.Contains(plan.Warnings[0], "lean") {
		t.Errorf("warnings %q", plan.Warnings)
	}

	f = newPromptFixture(t, edits("  whole: {mode: replace, text: Whole.}\n", "whole"))
	if plan, err = f.build(t, "pi", "-p", "hi"); err != nil {
		t.Fatal(err)
	}
	if after(plan.Arguments, "--system-prompt") == "" || f.launchFile(t, "system-prompt.md") != "Whole." {
		t.Errorf("arguments %q", plan.Arguments)
	}
}

// catalogReads lists the arguments of each `codex debug models` the fake ran.
func (f promptFixture) catalogReads(t *testing.T) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(f.dir, "bin", "codex.log"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

func (f promptFixture) codexConfig(t *testing.T, content string) {
	t.Helper()
	write(t, filepath.Join(f.dir, "codex-home", "config.toml"), content)
}

const lean = `  lean:
    mode: patch
    patch: [{op: remove_section, heading: "# Tools"}]
`

func TestBuildCodexSystemPromptsFollowItsConfiguration(t *testing.T) {
	t.Run("exec resume keeps the base prompt", func(t *testing.T) {
		f := newPromptFixture(t, edits("  whole: {mode: replace, text: Whole.}\n", "whole"))
		for _, native := range [][]string{{"exec", "resume", "--last"}, {"e", "resume", "--last"}, {"-m", "x", "exec", "--json", "resume"}} {
			plan, err := f.build(t, "codex", native...)
			if err != nil {
				t.Fatal(err)
			}
			for _, arg := range plan.Arguments {
				if strings.HasPrefix(arg, "model_instructions_file=") {
					t.Errorf("%q: arguments %q", native, plan.Arguments)
				}
			}
		}
	})

	t.Run("the profile picks the model and reaches the catalog", func(t *testing.T) {
		f := newPromptFixture(t, edits(lean, "lean"))
		f.codexConfig(t, "model = \"gpt-example\"\n[profiles.work]\nmodel = \"gpt-other\"\npersonality = \"none\"\n")
		if _, err := f.build(t, "codex", "-p", "work", "exec", "hi"); err != nil {
			t.Fatal(err)
		}
		if got := f.launchFile(t, "model-instructions.md"); got != "You are Other.\n\n" {
			t.Errorf("replacement %q: the profile's model, without its personality section", got)
		}
		if runs := f.catalogReads(t); len(runs) != 1 || !strings.Contains(runs[0], "--config=profile='work'") {
			t.Errorf("catalog reads %q", runs)
		}
	})

	t.Run("the top-level profile counts too", func(t *testing.T) {
		f := newPromptFixture(t, edits(lean, "lean"))
		f.codexConfig(t, "profile = \"work\"\n[profiles.work]\nmodel = \"gpt-other\"\n")
		if _, err := f.build(t, "codex", "exec", "hi"); err != nil {
			t.Fatal(err)
		}
		if got := f.launchFile(t, "model-instructions.md"); got != "You are Other.\n\n# Personality\nCool.\n\n" {
			t.Errorf("replacement %q", got)
		}
	})

	t.Run("a configured model_instructions_file wins", func(t *testing.T) {
		f := newPromptFixture(t, edits(lean, "lean"))
		f.codexConfig(t, "model = \"gpt-other\"\n[profiles.work]\nmodel_instructions_file = \"/work/acme/prompt.md\"\n")
		plan, err := f.build(t, "codex", "-p", "work", "exec", "hi")
		if err != nil {
			t.Fatal(err)
		}
		for _, arg := range plan.Arguments {
			if strings.HasPrefix(arg, "model_instructions_file=") {
				t.Errorf("arguments %q", plan.Arguments)
			}
		}
		if len(plan.Warnings) != 1 || !strings.Contains(plan.Warnings[0], "model_instructions_file") {
			t.Errorf("warnings %q", plan.Warnings)
		}
	})

	t.Run("a failed capture is not tried again at once", func(t *testing.T) {
		f := newPromptFixture(t, edits(lean, "lean"))
		for range 2 {
			plan, err := f.build(t, "codex", "-m", "gpt-missing", "exec", "hi")
			if err != nil {
				t.Fatal(err)
			}
			if len(plan.Warnings) != 1 {
				t.Errorf("warnings %q", plan.Warnings)
			}
		}
		if runs := f.catalogReads(t); len(runs) != 1 {
			t.Errorf("catalog reads %q", runs)
		}
	})
}

func TestBuildClaudeSystemPromptModel(t *testing.T) {
	patchTone := `  lean:
    mode: patch
    patch: [{op: replace, match: chatty, with: terse}]
`
	cases := []struct {
		name, want string
		setup      func(f promptFixture)
		native     []string
	}{
		{"--model wins", "flag-model", func(f promptFixture) {
			t.Setenv("ANTHROPIC_MODEL", "env-model")
		}, []string{"--model", "flag-model", "-p", "hi"}},
		{"ANTHROPIC_MODEL", "env-model", func(f promptFixture) {
			t.Setenv("ANTHROPIC_MODEL", "env-model")
			write(t, filepath.Join(f.work, ".claude", "settings.json"), `{"model":"project-model"}`)
		}, []string{"-p", "hi"}},
		{"the project's local settings", "local-model", func(f promptFixture) {
			write(t, filepath.Join(f.work, ".claude", "settings.json"), `{"model":"project-model"}`)
			write(t, filepath.Join(f.work, ".claude", "settings.local.json"), `{"model":"local-model"}`)
		}, []string{"-p", "hi"}},
		{"the user's settings", "user-model", func(f promptFixture) {
			dir := filepath.Join(f.dir, "claude-config")
			write(t, filepath.Join(dir, "settings.json"), `{"model":"user-model"}`)
			t.Setenv("CLAUDE_CONFIG_DIR", dir)
		}, []string{"-p", "hi"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Setenv("ANTHROPIC_MODEL", "")
			t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "none"))
			f := newPromptFixture(t, edits(patchTone, "lean"))
			c.setup(f)
			key := promptcapture.Key{Harness: "claude", Version: "2.1.353", Model: c.want}
			if err := promptcapture.NewStore(f.cache).
				Save(promptcapture.Captured{Key: key, Text: "Be chatty."}); err != nil {
				t.Fatal(err)
			}
			plan, err := f.build(t, "claude", c.native...)
			if err != nil {
				t.Fatal(err)
			}
			if got := f.launchFile(t, "system-prompt.md"); got != "Be terse." {
				t.Errorf("replacement %q, warnings %q", got, plan.Warnings)
			}
		})
	}
}

func TestBuildPiKeepsItsOwnSystemPrompt(t *testing.T) {
	f := newPromptFixture(t, edits("  note: {text: Note.}\n", "note"))
	plan, err := f.build(t, "pi", "--system-prompt", "Mine.", "-p", "hi")
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(plan.Arguments, filepath.Join(f.cache, "launches", "L", "append-system-prompt.md")) {
		t.Errorf("arguments %q", plan.Arguments)
	}
	if len(plan.Warnings) != 1 || !strings.Contains(plan.Warnings[0], "system prompt itself") {
		t.Errorf("warnings %q", plan.Warnings)
	}
}
