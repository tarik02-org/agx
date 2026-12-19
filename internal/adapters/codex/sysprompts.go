package codex

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/pelletier/go-toml/v2"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// PromptDefaults reads Codex's base instructions for a model from its model catalog, with the
// launch's configuration overrides and CODEX_HOME.
func (a Adapter) PromptDefaults(l adapters.Launch, requested string) adapters.PromptDefaults {
	d := adapters.PromptDefaults{Builtin: a.Name(), Model: model(l, requested)}
	executable, err := codexExecutable(l.Target)
	if err != nil {
		return d
	}
	args, _ := configArgs(l.Target.Arguments)
	d.Run = promptcapture.Run{Executable: executable, Args: args, Env: l.Target.Environ(homeVariable)}
	d.Capture = func(ctx context.Context, run promptcapture.Run, model string) (promptcapture.Captured, error) {
		text, err := promptcapture.Codex(ctx, run, model)
		return promptcapture.Captured{Sent: model, Text: text}, err
	}
	return d
}

// model is the model a launch's Codex runs: given with -m/--model, else with -c model=…
// (settings included), else the top-level model of CODEX_HOME/config.toml; "" when none names one.
func model(l adapters.Launch, requested string) string {
	if requested != "" {
		return requested
	}
	if m := adapters.FlagValue(l.Target.Arguments, "-m", "--model"); m != "" {
		return m
	}
	overrides, _ := configArgs(l.Target.Arguments)
	value := ""
	for _, o := range overrides {
		if v, ok := strings.CutPrefix(o, "--config=model="); ok {
			value = v
		}
	}
	if value != "" {
		var parsed struct {
			V string `toml:"v"`
		}
		if toml.Unmarshal([]byte("v = "+value), &parsed) == nil {
			return parsed.V
		}
		return value
	}
	home, err := home(l.Target)
	if err != nil {
		return ""
	}
	content, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if err != nil {
		return ""
	}
	var configured struct {
		Model string `toml:"model"`
	}
	if toml.Unmarshal(content, &configured) != nil {
		return ""
	}
	return configured.Model
}

// basePlan plans a process launch's base edits. A resumed session keeps the base prompt it
// started with, and one that sets model_instructions_file itself keeps that.
func (a Adapter) basePlan(l adapters.Launch) sysprompt.Plan {
	if a.Classify(config.ResolvedHarness{}, l.Native) == modeResume {
		return sysprompt.Plan{}
	}
	overrides, _ := configArgs(l.Target.Arguments)
	for _, o := range overrides {
		if strings.HasPrefix(o, "--config=model_instructions_file=") {
			l.Warn("the launch sets Codex's model_instructions_file itself; base system prompt edits do not apply")
			return sysprompt.Plan{}
		}
	}
	return l.BasePlan(a.PromptDefaults(l, ""))
}
