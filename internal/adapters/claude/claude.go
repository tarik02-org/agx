// Package claude adapts Claude Code: skills load from a per-launch plugin directory, instructions
// from an appended system prompt file, and MCP servers from inline --mcp-config.
package claude

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

const (
	modeInteractive = "interactive"
	modePrint       = "print"
	modeResume      = "resume"
)

type Adapter struct{}

func (Adapter) Name() string { return "claude" }

// LoadsMCPSkills: Claude Code lists the skills MCP servers serve over the MCP Skills extension itself.
func (Adapter) LoadsMCPSkills() {}

func (Adapter) Modes() []string {
	return []string{modeInteractive, modePrint, modeResume, config.ModePassthrough}
}

func (a Adapter) Executable(configured string) (string, error) {
	return adapters.FindExecutable(a.Name(), configured)
}

func (Adapter) Classify(_ config.ResolvedHarness, args []string) string {
	if adapters.Probe(args, "-v") {
		return config.ModePassthrough
	}
	if len(args) > 0 {
		switch args[0] {
		case "auth", "plugin", "plugins", "mcp", "doctor", "install", "update", "upgrade", "setup-token", "help",
			"agents", "attach", "auto-mode", "gateway", "import", "logs", "purge", "respawn", "rm", "stop", "kill",
			"ultrareview":
			return config.ModePassthrough
		}
	}
	mode := modeInteractive
	for _, a := range args {
		if a == "--" {
			break
		}
		name, _, _ := strings.Cut(a, "=")
		switch name {
		case "-p", "--print":
			// Print output and its flags apply even when a print run resumes a session.
			return modePrint
		case "-r", "--resume", "-c", "--continue", "--from-pr", "--teleport":
			mode = modeResume
		}
	}
	if streamInput(args) {
		// Agent SDK hosts run print sessions from stream-json input without -p.
		return modePrint
	}
	return mode
}

// AssignSession starts a new session under id with --session-id.
func (Adapter) AssignSession(args []string, id string) (string, []string) {
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		name, value, hasValue := strings.Cut(args[i], "=")
		switch {
		case name == "-r" || name == "--resume" || name == "-c" || name == "--continue" ||
			name == "--from-pr" || name == "--teleport":
			return "", args
		case name == "--session-id" && hasValue:
			return value, args
		case name == "--session-id" && i+1 < len(args):
			return args[i+1], args
		}
	}
	return id, append([]string{"--session-id", id}, args...)
}

// streamInput reports whether args read stream-json messages from standard input; the last
// --input-format wins.
func streamInput(args []string) bool {
	format := ""
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		if args[i] == "--input-format" && i+1 < len(args) {
			i++
			format = args[i]
		} else if value, ok := strings.CutPrefix(args[i], "--input-format="); ok {
			format = value
		}
	}
	return format == "stream-json"
}

// Directory is always the process directory: Claude has no working-directory flag.
func (Adapter) Directory(args []string, cwd string) (string, []string, error) {
	return adapters.ResolveDirectory(args, cwd, cwd, nil)
}

func (Adapter) Arguments(l adapters.Launch) ([]string, error) {
	var err error
	l.Artifacts, err = l.Materialize()
	if err != nil {
		return nil, err
	}
	prefix := []string{}
	// First: --mcp-config takes every value up to the next flag, so a prompt that followed it
	// would be read as another configuration file.
	if servers := l.HTTPServers(); len(servers) > 0 {
		b, err := json.Marshal(map[string]any{"mcpServers": servers})
		if err != nil {
			return nil, err
		}
		prefix = append(prefix, "--mcp-config", string(b))
	}
	prefix = append(prefix, "--plugin-dir", filepath.Join(l.Artifacts, "plugin"))
	base := sysprompt.Plan{}
	if l.HasBaseEdits() {
		if own := l.Target.Arguments; adapters.HasFlag(own, "--system-prompt", "--system-prompt-file") {
			l.Warn("the launch sets Claude Code's system prompt itself; base system prompt edits do not apply")
		} else {
			base = l.BasePlan(Adapter{}.PromptDefaults(l, ""))
		}
	}
	if base.Replaced {
		path, err := l.WriteLaunchFile("system-prompt.md", base.Replace)
		if err != nil {
			return nil, err
		}
		prefix = append(prefix, "--system-prompt-file", path)
	}
	appended := strings.TrimRight(string(l.Instructions), "\n")
	if base.Append != "" {
		appended = strings.TrimLeft(appended+"\n\n"+base.Append, "\n")
		path, err := l.WriteLaunchFile("append-system-prompt.md", appended)
		if err != nil {
			return nil, err
		}
		prefix = append(prefix, "--append-system-prompt-file", path)
	} else if len(l.Instructions) > 0 {
		prefix = append(prefix, "--append-system-prompt-file", l.InstructionsFile())
	}
	// An Agent SDK initialize request's appendSystemPrompt replaces the file's content, and its
	// systemPrompt the default prompt.
	if streamInput(l.Native) {
		if appended != "" {
			l.PrependInitializePrompt(appended)
		}
		replacement := ""
		if base.Replaced {
			replacement = base.Replace
		}
		if host := l.HostEdits(); len(host) > 0 || replacement != "" {
			l.EditInitialize(host, replacement)
		}
	}
	return prefix, nil
}

// model is the model a launch runs: its last --model, else its definition's settings model,
// else ANTHROPIC_MODEL, else the model of Claude Code's settings files: the launch directory's
// .claude/settings.local.json, then its .claude/settings.json, then the user's settings.json in
// CLAUDE_CONFIG_DIR or ~/.claude. "" for Claude Code's default.
func model(l adapters.Launch) string {
	if m := adapters.FlagValue(l.Target.Arguments, "--model"); m != "" {
		return m
	}
	if m := l.SettingString("model"); m != "" {
		return m
	}
	if m, ok := l.Target.Getenv("ANTHROPIC_MODEL"); ok && m != "" {
		return m
	}
	files := []string{}
	if l.Snapshot != nil {
		files = append(files,
			filepath.Join(l.Snapshot.Directory, ".claude", "settings.local.json"),
			filepath.Join(l.Snapshot.Directory, ".claude", "settings.json"),
		)
	}
	if dir, ok := l.Target.Getenv("CLAUDE_CONFIG_DIR"); ok && dir != "" {
		files = append(files, filepath.Join(dir, "settings.json"))
	} else if home, err := os.UserHomeDir(); err == nil {
		files = append(files, filepath.Join(home, ".claude", "settings.json"))
	}
	for _, file := range files {
		var settings struct {
			Model string `json:"model"`
		}
		if b, err := os.ReadFile(file); err == nil && json.Unmarshal(b, &settings) == nil && settings.Model != "" {
			return settings.Model
		}
	}
	return ""
}

// PromptDefaults captures Claude Code's default prompt by running it against a stub of its API.
func (a Adapter) PromptDefaults(l adapters.Launch, requested string) adapters.PromptDefaults {
	executable := l.Target.Resolved
	if executable == "" {
		executable, _ = a.Executable(l.Target.Executable)
	}
	d := adapters.PromptDefaults{
		Builtin: a.Name(),
		Run:     promptcapture.Run{Executable: executable, Env: l.Target.Environ()},
		Model:   cmp.Or(requested, model(l)),
	}
	if executable != "" {
		d.Capture = promptcapture.Claude
	}
	return d
}
