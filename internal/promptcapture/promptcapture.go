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

// Key names a captured prompt: a built-in harness, its version and a model.
type Key struct {
	Harness string `json:"harness"`
	Version string `json:"version"`
	Model   string `json:"model"`
}

// Captured is a harness's default system prompt as the cache keeps it.
type Captured struct {
	Key
	// Sent is the model the harness's request named, when it names one; it may differ from
	// Key.Model, which is DefaultModel for launches that name none.
	Sent     string    `json:"sent,omitempty"`
	Text     string    `json:"text"`
	Captured time.Time `json:"captured"`
}

// Store keeps captured prompts under the cache directory.
type Store struct{ dir string }

func NewStore(cache string) Store { return Store{dir: filepath.Join(cache, "system-prompts")} }

func (s Store) path(k Key) string {
	return filepath.Join(s.dir, config.Digest(k)[:32]+".json")
}

// Load reads the prompt captured for k.
func (s Store) Load(k Key) (Captured, bool) {
	b, err := os.ReadFile(s.path(k))
	if err != nil {
		return Captured{}, false
	}
	var c Captured
	if json.Unmarshal(b, &c) != nil || c.Key != k || c.Text == "" {
		return Captured{}, false
	}
	return c, true
}

// Save records a captured prompt.
func (s Store) Save(c Captured) error { return securefs.WriteCacheJSON(s.path(c.Key), c) }

// List reads every captured prompt of harness, newest first.
func (s Store) List(harness string) []Captured {
	entries, _ := os.ReadDir(s.dir)
	out := []Captured{}
	for _, entry := range entries {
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
// models`, which follows its configuration (CODEX_HOME) and refreshes a stale catalog.
func Codex(ctx context.Context, run Run, model string) (string, error) {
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
	return CodexInstructions(stdout.Bytes(), model)
}

// CodexInstructions picks model's base instructions from `codex debug models` output: its
// model_messages.instructions_template, or base_instructions in catalogs without one.
func CodexInstructions(catalog []byte, model string) (string, error) {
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
