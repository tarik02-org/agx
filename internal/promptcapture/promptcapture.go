// Package promptcapture reads the default system prompts of harnesses that do not publish them,
// which patching their prompt needs, and keeps them in the cache by harness, version and model.
// Claude Code's is read from the request it sends a local stub of its API; Codex's from its
// model catalog.
package promptcapture

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/securefs"
)

// DefaultModel keys the default prompt of a launch that names no model.
const DefaultModel = "default"

// Timeout bounds one capture.
const Timeout = 30 * time.Second

// versionTimeout bounds running a harness's --version.
const versionTimeout = 10 * time.Second

// Key names a captured prompt: a built-in harness, its version and a model, and the rest of the
// harness configuration the prompt depends on.
type Key struct {
	Harness string `json:"harness"`
	Version string `json:"version"`
	Model   string `json:"model"`
	// Context digests the configuration besides the model that picks the prompt, such as Codex's
	// home, profile and provider; empty when nothing else does.
	Context string `json:"context,omitempty"`
}

// Captured is a harness's default system prompt as the cache keeps it.
type Captured struct {
	Key
	// Sent is the model the harness's request named, when it names one; it may differ from
	// Key.Model, which is DefaultModel for launches that name none.
	Sent     string    `json:"sent,omitempty"`
	Text     string    `json:"text"`
	Captured time.Time `json:"captured"`
	// Pushed lists the MCP server definitions, by digest, that took the prompt.
	Pushed []string `json:"pushed,omitempty"`
}

// failureWait is how long a failed capture is not tried again, so a harness that cannot be
// captured does not hold up every launch.
const failureWait = 10 * time.Minute

// unusedEntries is how long an entry no launch read or wrote is kept.
const unusedEntries = 30 * 24 * time.Hour

// Store keeps captured prompts under the cache directory.
type Store struct{ dir string }

func NewStore(cache string) Store { return Store{dir: filepath.Join(cache, "system-prompts")} }

func (s Store) path(k Key) string {
	return filepath.Join(s.dir, config.Digest(k)[:32]+".json")
}

func (s Store) failurePath(k Key) string {
	return filepath.Join(s.dir, config.Digest(k)[:32]+".failed.json")
}

// Load reads the prompt captured for k, unless it is older than maxAge (0: any age).
func (s Store) Load(k Key, maxAge time.Duration) (Captured, bool) {
	b, err := os.ReadFile(s.path(k))
	if err != nil {
		return Captured{}, false
	}
	var c Captured
	if json.Unmarshal(b, &c) != nil || c.Key != k || c.Text == "" ||
		maxAge > 0 && time.Since(c.Captured) > maxAge {
		return Captured{}, false
	}
	return c, true
}

// Save records a captured prompt, which no server took yet, and forgets an earlier failure.
func (s Store) Save(c Captured) error {
	c.Pushed = nil
	_ = os.Remove(s.failurePath(c.Key))
	return securefs.WriteCacheJSON(s.path(c.Key), c)
}

// MarkPushed records that the server definition digest names took the prompt of k.
func (s Store) MarkPushed(k Key, server string) error {
	c, ok := s.Load(k, 0)
	if !ok {
		return nil
	}
	if slices.Contains(c.Pushed, server) {
		return nil
	}
	c.Pushed = append(c.Pushed, server)
	return securefs.WriteCacheJSON(s.path(k), c)
}

type failure struct {
	Key    Key       `json:"key"`
	Error  string    `json:"error"`
	Failed time.Time `json:"failed"`
}

// SaveFailure records that capturing k failed with err at now.
func (s Store) SaveFailure(k Key, err error, now time.Time) error {
	return securefs.WriteCacheJSON(s.failurePath(k), failure{Key: k, Error: err.Error(), Failed: now})
}

// Failed returns why capturing k failed, when it failed recently enough not to try again.
func (s Store) Failed(k Key, now time.Time) (string, bool) {
	b, err := os.ReadFile(s.failurePath(k))
	if err != nil {
		return "", false
	}
	var f failure
	if json.Unmarshal(b, &f) != nil || f.Key != k || now.Sub(f.Failed) > failureWait {
		return "", false
	}
	return f.Error, true
}

// List reads every captured prompt of harness, newest first.
func (s Store) List(harness string) []Captured {
	entries, _ := os.ReadDir(s.dir)
	out := []Captured{}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".failed.json") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(s.dir, entry.Name()))
		if err != nil {
			continue
		}
		var c Captured
		if json.Unmarshal(b, &c) == nil && c.Text != "" && (harness == "" || c.Harness == harness) {
			out = append(out, c)
		}
	}
	slices.SortFunc(out, func(a, b Captured) int { return b.Captured.Compare(a.Captured) })
	return out
}

// RemoveUnused deletes the entries no launch wrote for a month, and stale failures.
func (s Store) RemoveUnused(now time.Time) {
	entries, _ := os.ReadDir(s.dir)
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		age := now.Sub(info.ModTime())
		if age > unusedEntries || strings.HasSuffix(entry.Name(), ".failed.json") && age > failureWait {
			_ = os.Remove(filepath.Join(s.dir, entry.Name()))
		}
	}
}

// VersionOutput runs executable --version with env (nil: this process's) and returns its standard
// output, or its standard error when only that names a version: some Pi releases print the bare
// version there.
func VersionOutput(ctx context.Context, executable string, env []string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, versionTimeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, executable, "--version")
	cmd.Stdout, cmd.Stderr, cmd.Env = &stdout, &stderr, env
	err := cmd.Run()
	if !VersionPattern.Match(stdout.Bytes()) && VersionPattern.Match(stderr.Bytes()) {
		return stderr.String(), err
	}
	return stdout.String(), err
}

// VersionPattern finds a version in --version output, bare (0.73.1) or within text
// (codex-cli 0.162.1, v1.2.3).
var VersionPattern = regexp.MustCompile(`\d+\.\d+\.\d+`)

// Version is the version executable reports, such as 2.1.353.
func Version(ctx context.Context, executable string, env []string) (string, error) {
	output, err := VersionOutput(ctx, executable, env)
	if err != nil {
		return "", fmt.Errorf("%s --version: %w", executable, err)
	}
	version := VersionPattern.FindString(output)
	if version == "" {
		return "", fmt.Errorf("%s --version names no version", executable)
	}
	return version, nil
}

// Run is how a capture runs the harness: its executable and environment (nil: this process's).
type Run struct {
	Executable string
	// Args precede the capture's own arguments, such as Codex's configuration overrides.
	Args []string
	Env  []string
}

// Codex reads the base instructions Codex sends model from its model catalog, `codex debug
// models`, which follows its configuration (CODEX_HOME, run.Args) and refreshes a stale
// catalog, rendered for personality as Codex renders them.
func Codex(ctx context.Context, run Run, model, personality string) (string, error) {
	if model == "" || model == DefaultModel {
		return "", errors.New("codex: no model to read the default prompt of")
	}
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, run.Executable, append(slices.Clone(run.Args), "debug", "models")...)
	cmd.Stdout, cmd.Stderr, cmd.Env = &stdout, &stderr, run.Env
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("codex debug models: %w: %s", err, firstLine(stderr.String()))
	}
	return CodexInstructions(stdout.Bytes(), model, personality)
}

// CodexInstructions picks model's base instructions from `codex debug models` output: its
// model_messages.instructions_template, literal text since Codex dropped its personality
// variables, or base_instructions in catalogs without one. With personality "none", Codex leaves
// out the template's "# Personality" section, through the next top-level heading.
func CodexInstructions(catalog []byte, model, personality string) (string, error) {
	text, err := codexTemplate(catalog, model)
	if err != nil || personality != "none" {
		return text, err
	}
	return withoutPersonality(text), nil
}

func codexTemplate(catalog []byte, model string) (string, error) {
	var parsed struct {
		Models []struct {
			Slug             string  `json:"slug"`
			BaseInstructions *string `json:"base_instructions"`
			ModelMessages    *struct {
				InstructionsTemplate *string `json:"instructions_template"`
			} `json:"model_messages"`
		} `json:"models"`
	}
	if err := json.Unmarshal(catalog, &parsed); err != nil {
		return "", fmt.Errorf("codex debug models: %w", err)
	}
	for _, m := range parsed.Models {
		if m.Slug != model {
			continue
		}
		if m.ModelMessages != nil && m.ModelMessages.InstructionsTemplate != nil &&
			*m.ModelMessages.InstructionsTemplate != "" {
			return *m.ModelMessages.InstructionsTemplate, nil
		}
		if m.BaseInstructions != nil && *m.BaseInstructions != "" {
			return *m.BaseInstructions, nil
		}
		return "", fmt.Errorf("codex model %s has no base instructions", model)
	}
	return "", fmt.Errorf("codex knows no model %s", model)
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return s
}

// withoutPersonality removes the line "# Personality" through the line before the next level-one
// heading, as Codex does for personality "none" (models-manager's strip_personality_section).
func withoutPersonality(text string) string {
	start, end, offset := -1, len(text), 0
	for _, line := range strings.SplitAfter(text, "\n") {
		bare := strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
		if start >= 0 {
			if rest, ok := strings.CutPrefix(bare, "#"); ok &&
				(rest == "" || strings.HasPrefix(rest, " ") || strings.HasPrefix(rest, "\t")) {
				end = offset
				break
			}
		} else if bare == "# Personality" {
			start = offset
		}
		offset += len(line)
	}
	if start < 0 {
		return text
	}
	return text[:start] + text[end:]
}
