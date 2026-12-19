package adapters

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// Capture reads a harness's default system prompt for model by running it as run says.
type Capture func(ctx context.Context, run promptcapture.Run, model string) (promptcapture.Captured, error)

// PromptDefaults finds the default system prompt of a launch's harness, from the cache or by
// capturing it.
type PromptDefaults struct {
	// Builtin is the built-in harness the prompt is the default of.
	Builtin string
	// Run is how a capture runs the harness.
	Run promptcapture.Run
	// Capture reads the prompt; nil for harnesses whose default agx cannot read.
	Capture Capture
	// Model is the model the launch runs; "" for the harness's default.
	Model string
}

// Default returns the default prompt for model ("" or promptcapture.DefaultModel when the launch
// names none), capturing it into the launch's cache when it holds none for the harness's
// version. A capture is reported to l's plan, which the daemon pushes to MCP servers taking
// them.
func (l Launch) Default(d PromptDefaults, model string) (string, error) {
	if d.Capture == nil {
		return "", sysprompt.ErrNoDefault
	}
	if model == "" {
		model = promptcapture.DefaultModel
	}
	ctx, cancel := context.WithTimeout(context.Background(), promptcapture.Timeout)
	defer cancel()
	version, err := promptcapture.Version(ctx, d.Run.Executable, d.Run.Env)
	if err != nil {
		return "", err
	}
	key := promptcapture.Key{Harness: d.Builtin, Version: version, Model: model}
	store := promptcapture.NewStore(l.Cache)
	if c, ok := store.Load(key); ok {
		return c.Text, nil
	}
	captured, err := d.Capture(ctx, d.Run, model)
	if err != nil {
		return "", err
	}
	captured.Key, captured.Captured = key, time.Now()
	if err := store.Save(captured); err != nil {
		return "", err
	}
	if l.plan != nil {
		l.plan.Captured = append(l.plan.Captured, captured)
	}
	return captured.Text, nil
}

// BasePlan plans the launch's base edits (sysprompt.PlanBase), reading the default prompt
// through d when the edits need it, and warns of each miss and of a default it could not read.
func (l Launch) BasePlan(d PromptDefaults) sysprompt.Plan {
	plan, err := sysprompt.PlanBase(l.SystemPrompts, func() (string, error) { return l.Default(d, d.Model) })
	if err != nil {
		reason := err.Error()
		if errors.Is(err, sysprompt.ErrNoDefault) {
			reason = "agx cannot read its default prompt"
		}
		l.Warn(fmt.Sprintf(
			"system prompt edits of %s's base prompt need its default prompt, but %s; applying only their appends",
			cmp.Or(d.Builtin, "the harness"),
			reason,
		))
	}
	l.WarnMisses(plan.Misses)
	return plan
}

// WarnMisses reports each patch operation that found nothing.
func (l Launch) WarnMisses(misses []sysprompt.Miss) {
	for _, m := range misses {
		l.Warn(m.String())
	}
}

// HostEdits are the launch's edits of what a host adds to the system prompt.
func (l Launch) HostEdits() []sysprompt.Edit {
	return sysprompt.For(l.SystemPrompts, sysprompt.TargetHost)
}

// HasBaseEdits reports whether the launch edits the harness's base prompt.
func (l Launch) HasBaseEdits() bool {
	return len(sysprompt.For(l.SystemPrompts, sysprompt.TargetBase)) > 0
}

// WriteLaunchFile writes a file of the launch's own, removed with the launch, and returns its
// path.
func (l Launch) WriteLaunchFile(name, content string) (string, error) {
	if l.ID == "" {
		return "", errors.New("the launch has no files of its own")
	}
	dir := l.LaunchDirectory()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, name)
	return path, os.WriteFile(path, []byte(content), 0o600)
}

// PromptDefaulter is an adapter that can read its harness's default system prompt.
type PromptDefaulter interface {
	// PromptDefaults says how to read the default prompt of l's harness for the model it runs:
	// requested, when a thread's request names one, or the one l names.
	PromptDefaults(l Launch, requested string) PromptDefaults
}

// ThreadBasePlan plans the base edits of a thread launch l for model, as a relay asks once the
// thread's model is known; it returns the warnings and the captures the plan made.
func ThreadBasePlan(a Launcher, l Launch, model string) (sysprompt.Plan, Plan, error) {
	var collected Plan
	l.plan = &collected
	var err error
	if l.SystemPrompts, err = l.Snapshot.SystemPromptEdits(); err != nil {
		return sysprompt.Plan{}, collected, err
	}
	d := PromptDefaults{Model: model}
	if p, ok := a.(PromptDefaulter); ok {
		d = p.PromptDefaults(l, model)
	}
	return l.BasePlan(d), collected, nil
}

// FlagValue is the value the last of the flags names gives in args before "--", written as
// --flag value or --flag=value; "" when none does.
func FlagValue(args []string, names ...string) string {
	value := ""
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		for _, name := range names {
			if args[i] == name && i+1 < len(args) {
				value = args[i+1]
			} else if v, ok := strings.CutPrefix(args[i], name+"="); ok && strings.HasPrefix(name, "--") {
				value = v
			}
		}
	}
	return value
}

// HasFlag reports whether args before "--" use one of the flags names, alone or with =value.
func HasFlag(args []string, names ...string) bool {
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		flag, _, _ := strings.Cut(args[i], "=")
		if slices.Contains(names, flag) {
			return true
		}
	}
	return false
}

// SettingString is a string setting, "" when unset or not a string.
func (l Launch) SettingString(key string) string {
	value, _ := l.Settings[key].(string)
	return value
}

// EditInitialize asks the wrapper to edit the first stream-json initialize request the harness
// reads: host edits apply to its string appendSystemPrompt and systemPrompt, and base becomes its
// systemPrompt when it sends none.
func (l Launch) EditInitialize(host []sysprompt.Edit, base string) {
	if l.plan != nil {
		l.plan.HostSystemPrompts = host
		l.plan.InitializeBaseSystemPrompt = base
	}
}
