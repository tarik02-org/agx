package cli

import (
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/spf13/cobra"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/cli/ui"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/mcpsysprompts"
	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// systemPromptCommand inspects harness system prompts: the default agx captured, and what the
// edits selected for a directory make of it.
func systemPromptCommand(a *app) *cobra.Command {
	command := &cobra.Command{
		Use:     "system-prompt",
		Short:   "Show harness default system prompts and what edits make of them",
		GroupID: "config",
	}
	var model, directory string
	var refresh, edited bool
	show := &cobra.Command{
		Use:   "show <harness>",
		Short: "Print a harness's default system prompt, captured once per version and model",
		Long: "Print the default system prompt of a harness definition's built-in harness (Claude Code, Codex), " +
			"from the cache or by capturing it. With --edited, print what the base edits selected for the " +
			"directory make of it, and report the patch operations that find nothing.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := a.config()
			if err != nil {
				return err
			}
			h, err := c.Harness(args[0])
			if err != nil {
				return err
			}
			launcher, ok := a.registry.Launcher(h.Builtin)
			if !ok {
				return fmt.Errorf("harness %s has no process launcher", h.Builtin)
			}
			defaulter, ok := launcher.(adapters.PromptDefaulter)
			if !ok {
				return fmt.Errorf("agx cannot read %s's default system prompt", h.Builtin)
			}
			snapshot, err := c.Resolve(directory, args[0])
			if err != nil {
				return err
			}
			l := adapters.Launch{
				Snapshot: snapshot,
				Cache:    a.paths.Cache,
				Target:   adapters.InstallTarget(h, os.LookupEnv),
				Settings: h.Settings,
			}
			d := defaulter.PromptDefaults(l, model)
			if d.Capture == nil {
				return fmt.Errorf("cannot find the %s executable", h.Builtin)
			}
			text, err := defaultPrompt(cmd, a.paths.Cache, d, refresh)
			if err != nil {
				return err
			}
			misses := []sysprompt.Miss{}
			if edited {
				edits, err := withServedEdits(snapshot, a.paths.Cache).SystemPromptEdits()
				if err != nil {
					return err
				}
				text, misses = sysprompt.Apply(text, sysprompt.For(edits, sysprompt.TargetBase))
			}
			document := struct {
				Harness string           `json:"harness"`
				Model   string           `json:"model"`
				Text    string           `json:"text"`
				Misses  []sysprompt.Miss `json:"misses"`
			}{h.Builtin, d.Model, text, misses}
			return emit(document, func() error {
				for _, m := range misses {
					ui.Diagnose(ui.Warn, "%s", m.String())
				}
				_, err := io.WriteString(cmd.OutOrStdout(), text)
				return err
			})
		},
	}
	show.Flags().StringVar(&model, "model", "", "the model whose default to show (default: the definition's)")
	show.Flags().BoolVar(&refresh, "refresh", false, "capture the default again, replacing the cached one")
	show.Flags().BoolVar(&edited, "edited", false, "apply the base edits selected for the directory")
	show.Flags().StringVarP(&directory, "directory", "C", ".", "the directory whose edits --edited applies")
	command.AddCommand(show)
	return command
}

// defaultPrompt reads the default prompt d names from the cache, or captures it.
func defaultPrompt(cmd *cobra.Command, cache string, d adapters.PromptDefaults, refresh bool) (string, error) {
	model := d.Model
	if model == "" {
		model = promptcapture.DefaultModel
	}
	version, err := promptcapture.Version(cmd.Context(), d.Run.Executable, d.Run.Env)
	if err != nil {
		return "", err
	}
	key := promptcapture.Key{Harness: d.Builtin, Version: version, Model: model}
	store := promptcapture.NewStore(cache)
	if c, ok := store.Load(key); ok && !refresh {
		return c.Text, nil
	}
	captured, err := d.Capture(cmd.Context(), d.Run, model)
	if err != nil {
		return "", errors.Join(fmt.Errorf("capturing %s %s's default prompt", d.Builtin, version), err)
	}
	captured.Key, captured.Captured = key, time.Now()
	if err := store.Save(captured); err != nil {
		return "", err
	}
	return captured.Text, nil
}

// withServedEdits adds the edits the snapshot's servers served its last launches, as cached.
func withServedEdits(snapshot *config.Snapshot, cache string) *config.Snapshot {
	store := mcpsysprompts.NewStore(cache)
	entries := map[config.ID]mcpsysprompts.Entry{}
	for _, id := range snapshot.MCPSystemPromptServers() {
		if entry, ok := store.Load(id, mcpskills.Definition(snapshot, id)); ok && !entry.Fetched.IsZero() {
			entries[id] = entry
		}
	}
	return mcpsysprompts.With(snapshot, entries)
}
