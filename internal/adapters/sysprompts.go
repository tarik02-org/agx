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

	"github.com/tarik02-org/agx/internal/config"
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
	// Context digests what else picks the prompt (promptcapture.Key.Context).
	Context string
	// MaxAge is how long a captured prompt holds, 0 for as long as the harness's version: a
	// prompt read from a catalog the harness refreshes goes stale.
	MaxAge time.Duration
}

// Key is the cache key of the prompt d reads, for the harness's version.
func (d PromptDefaults) Key(ctx context.Context) (promptcapture.Key, error) {
	version, err := promptcapture.Version(ctx, d.Run.Executable, d.Run.Env)
	if err != nil {
		return promptcapture.Key{}, err
	}
	return promptcapture.Key{
		Harness: d.Builtin,
		Version: version,
		Model:   cmp.Or(d.Model, promptcapture.DefaultModel),
		Context: d.Context,
	}, nil
}

// ReadDefault returns the default prompt d reads from the cache under cache, or captures it
// there: unless refresh, when a capture failed recently it fails without trying again. fresh
// reports a capture.
func ReadDefault(
	ctx context.Context,
	cache string,
	d PromptDefaults,
	refresh bool,
) (c promptcapture.Captured, fresh bool, err error) {
	if d.Capture == nil {
		return c, false, sysprompt.ErrNoDefault
	}
	ctx, cancel := context.WithTimeout(ctx, promptcapture.Timeout)
	defer cancel()
	key, err := d.Key(ctx)
	if err != nil {
		return c, false, err
	}
	store := promptcapture.NewStore(cache)
	if !refresh {
		if c, ok := store.Load(key, d.MaxAge); ok {
			return c, false, nil
		}
		if reason, ok := store.Failed(key, time.Now()); ok {
			return c, false, fmt.Errorf("capturing it failed less than ten minutes ago: %s", reason)
		}
	}
	captured, err := d.Capture(ctx, d.Run, key.Model)
	if err != nil {
		_ = store.SaveFailure(key, err, time.Now())
		return c, false, err
	}
	captured.Key, captured.Captured = key, time.Now()
	if err := store.Save(captured); err != nil {
		return c, false, err
	}
	return captured, true, nil
}

// Default returns the default prompt d reads for the launch, capturing it into the launch's cache
// when it holds none. A capture whose request names another model than the launch asked for warns.
func (l Launch) Default(d PromptDefaults) (string, error) {
	c, fresh, err := ReadDefault(l.Context(), l.Cache, d, false)
	if err != nil {
		return "", err
	}
	if fresh && d.Model != "" && c.Sent != "" && !strings.Contains(c.Sent, d.Model) {
		l.Warn(fmt.Sprintf(
			"%s was asked for model %s but sent %s; its captured default prompt may be another model's",
			d.Builtin, d.Model, c.Sent,
		))
	}
	return c.Text, nil
}

// Context is the context of the request preparing the launch.
func (l Launch) Context() context.Context {
	if l.ctx == nil {
		return context.Background()
	}
	return l.ctx
}

// BasePlan plans the launch's base edits (sysprompt.PlanBase), reading the default prompt
// through d when the edits need it, and warns of each miss and of a default it could not read.
func (l Launch) BasePlan(d PromptDefaults) sysprompt.Plan {
	plan, err := sysprompt.PlanBase(l.SystemPrompts, func() (string, error) { return l.Default(d) })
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

// BasePlanner is a PromptDefaulter with its own rules for when base edits apply.
type BasePlanner interface {
	// PlanBase plans l's base edits for requested, "" for the model l names.
	PlanBase(l Launch, requested string) sysprompt.Plan
}

// ThreadBasePlan plans the base edits of a thread launch l for model, as a relay asks once the
// thread's model is known; it returns the warnings and the captures the plan made.
func ThreadBasePlan(ctx context.Context, a Launcher, l Launch, model string) (sysprompt.Plan, Plan, error) {
	var collected Plan
	l.plan, l.ctx = &collected, ctx
	var err error
	if l.SystemPrompts, err = l.Snapshot.SystemPromptEdits(); err != nil {
		return sysprompt.Plan{}, collected, err
	}
	if p, ok := a.(BasePlanner); ok {
		return p.PlanBase(l, model), collected, nil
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

// MergedSettings are definition h's settings with those native gives layered over them, as a
// launch of a and its thread launches run with; h's own when a merges none.
func MergedSettings(a Launcher, h config.ResolvedHarness, native []string, directory string) map[string]any {
	if m, ok := a.(NativeSettingsMerger); ok && len(h.Settings) > 0 {
		if merged, _, err := m.MergeNativeSettings(h.Settings, native, directory); err == nil {
			return merged
		}
	}
	return h.Settings
}
