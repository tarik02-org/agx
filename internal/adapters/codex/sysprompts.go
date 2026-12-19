package codex

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/pelletier/go-toml/v2"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// catalogAge is how long a prompt read from Codex's model catalog holds: Codex refreshes the
// catalog from its provider.
const catalogAge = 24 * time.Hour

// promptSettings are the configuration keys that pick Codex's base prompt.
type promptSettings struct {
	Model                 string `toml:"model"`
	ModelProvider         string `toml:"model_provider"`
	Personality           string `toml:"personality"`
	ModelInstructionsFile string `toml:"model_instructions_file"`
}

// effective is the configuration a launch's Codex runs with, as far as its base prompt goes.
type effective struct {
	promptSettings
	home, profile string
}

// effectiveConfig layers a launch's -c overrides and -m over the selected profile of
// CODEX_HOME/config.toml (-p, -c profile=, or its top-level profile) over its top level.
func effectiveConfig(l adapters.Launch) effective {
	e := effective{}
	e.home, _ = home(l.Target)
	var file struct {
		promptSettings
		Profile  string                    `toml:"profile"`
		Profiles map[string]promptSettings `toml:"profiles"`
	}
	if content, err := os.ReadFile(filepath.Join(e.home, "config.toml")); err == nil {
		_ = toml.Unmarshal(content, &file)
	}
	overrides, profile := configArgs(l.Target.Arguments)
	cli := map[string]string{}
	for _, o := range overrides {
		key, value, ok := strings.Cut(strings.TrimPrefix(o, "--config="), "=")
		if !ok {
			continue
		}
		var parsed struct {
			V string `toml:"v"`
		}
		if toml.Unmarshal([]byte("v = "+value), &parsed) == nil {
			value = parsed.V
		}
		cli[strings.TrimSpace(key)] = value
	}
	e.profile = firstOf(profile, cli["profile"], file.Profile)
	selected := file.Profiles[e.profile]
	e.Model = firstOf(adapters.FlagValue(l.Target.Arguments, "-m", "--model"), cli["model"], selected.Model, file.Model)
	e.ModelProvider = firstOf(cli["model_provider"], selected.ModelProvider, file.ModelProvider)
	e.Personality = firstOf(cli["personality"], selected.Personality, file.Personality)
	e.ModelInstructionsFile = firstOf(
		cli["model_instructions_file"], selected.ModelInstructionsFile, file.ModelInstructionsFile,
	)
	return e
}

func firstOf(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// PromptDefaults reads Codex's base instructions for a model from its model catalog, with the
// launch's configuration overrides, profile and CODEX_HOME, rendered for its personality.
func (a Adapter) PromptDefaults(l adapters.Launch, requested string) adapters.PromptDefaults {
	e := effectiveConfig(l)
	d := adapters.PromptDefaults{
		Builtin: a.Name(),
		Model:   firstOf(requested, e.Model),
		Context: config.Digest([]string{e.home, e.profile, e.ModelProvider, e.Personality})[:16],
		MaxAge:  catalogAge,
	}
	executable, err := codexExecutable(l.Target)
	if err != nil {
		return d
	}
	args, _ := configArgs(l.Target.Arguments)
	if e.profile != "" {
		// debug models takes no --profile; the profile key selects it as well.
		if value, err := tomlValue(e.profile); err == nil {
			args = append(slices.Clone(args), "--config=profile="+value)
		}
	}
	d.Run = promptcapture.Run{Executable: executable, Args: args, Env: l.Target.Environ(homeVariable)}
	personality := e.Personality
	d.Capture = func(ctx context.Context, run promptcapture.Run, model string) (promptcapture.Captured, error) {
		if model == promptcapture.DefaultModel {
			model = ""
		}
		text, err := promptcapture.Codex(ctx, run, model, personality)
		return promptcapture.Captured{Sent: model, Text: text}, err
	}
	return d
}

// basePlan plans a process launch's base edits. A resumed session keeps the base prompt it
// started with, and a launch whose configuration sets model_instructions_file keeps that.
func (a Adapter) basePlan(l adapters.Launch) sysprompt.Plan {
	if resumes(l.Native) {
		return sysprompt.Plan{}
	}
	return a.PlanBase(l, "")
}

// PlanBase plans the base edits of l for requested, "" for the configured model; a configuration
// setting model_instructions_file keeps it.
func (a Adapter) PlanBase(l adapters.Launch, requested string) sysprompt.Plan {
	if effectiveConfig(l).ModelInstructionsFile != "" {
		l.Warn("Codex's configuration sets model_instructions_file itself; base system prompt edits do not apply")
		return sysprompt.Plan{}
	}
	return l.BasePlan(a.PromptDefaults(l, requested))
}

// resumes reports whether args continue a session: `codex resume`, or `codex exec resume`
// (`e resume`). A fork starts a new one, as app-server thread/fork does.
func resumes(args []string) bool {
	positional := []string{}
	for i := 0; i < len(args) && args[i] != "--" && len(positional) < 2; i++ {
		switch {
		case slices.Contains(valueFlags, args[i]):
			i++
		case strings.HasPrefix(args[i], "-") && args[i] != "-":
		default:
			positional = append(positional, args[i])
		}
	}
	if len(positional) == 0 {
		return false
	}
	switch positional[0] {
	case "resume":
		return true
	case "exec", "e":
		return len(positional) > 1 && positional[1] == "resume"
	}
	return false
}
