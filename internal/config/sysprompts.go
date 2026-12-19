package config

import (
	"cmp"
	"errors"
	"fmt"
	"os"

	"go.yaml.in/yaml/v4"

	"github.com/tarik02-org/agx/internal/sysprompt"
)

// ResourceSystemPrompt is the resource kind of a selected system prompt edit.
const ResourceSystemPrompt = "system_prompt"

// SystemPromptItem is a system_prompts selection entry: an ID or an inline definition with an id.
type SystemPromptItem struct {
	ID           ID `yaml:"id"      jsonschema_description:"System prompt edit ID."`
	SystemPrompt `     yaml:",inline"`
	item         item
}

type systemPromptItemFields SystemPromptItem

func (s *SystemPromptItem) UnmarshalYAML(node *yaml.Node) error {
	var fields systemPromptItemFields
	i, err := decodeItem(node, &fields)
	fields.item = i
	*s = SystemPromptItem(fields)
	return err
}

func (m *merger) systemPromptItem(entry SystemPromptItem) (ID, error) {
	if !entry.item.inline {
		return qualify(m.ns, ID(entry.item.scalar)), nil
	}
	at := m.itemAt(entry.item)
	if entry.ID == "" {
		return "", errorAt(at, "an inline system prompt edit needs an id")
	}
	return qualify(m.ns, entry.ID), m.addSystemPrompt(entry.ID, entry.SystemPrompt, at, true)
}

func (m *merger) addSystemPrompt(id ID, p SystemPrompt, at Source, inline bool) error {
	name := qualify(m.ns, id)
	existing, exists := m.c.SystemPrompts[name]
	if apply, err := m.conflict(
		KindSystemPrompts,
		name,
		prior{exists, existing.Inline, existing.Source},
		p.Override,
		inline,
		at,
	); err != nil || !apply {
		return err
	}
	if existing.Package != "" {
		delete(m.c.Packages, existing.Package)
	}
	p.Target = cmp.Or(p.Target, sysprompt.TargetBase)
	p.Mode = cmp.Or(p.Mode, sysprompt.ModeAppend)
	p.OnMiss = cmp.Or(p.OnMiss, sysprompt.OnMissWarn)
	p.Package = ""
	var err error
	switch {
	case p.Git != "":
		if err := checkoutPath(at, "system prompt", name, p.Path); err != nil {
			return err
		}
		p.Package, err = m.anonymous(ResourceSystemPrompt, name, p.GitSource, at)
	case p.Path != "":
		if p.Path, err = m.file(p.Path); err != nil {
			err = errorAt(at, "system prompt %s: %w", name, err)
		}
	}
	if err != nil {
		return err
	}
	p.Inline, p.Override, p.Source = inline, false, at
	m.c.SystemPrompts[name] = p
	return nil
}

// Read returns the edit's text: written in configuration or read from its file; empty for a
// patch.
func (p SystemPrompt) Read() (string, error) {
	if p.Mode == sysprompt.ModePatch || p.Path == "" {
		return p.Text, nil
	}
	b, err := os.ReadFile(p.Path)
	return string(b), err
}

// validate checks what the schema cannot: an edit's text or patch fits its mode, and each
// patch operation has the fields its kind needs.
func (p SystemPrompt) validate() error {
	switch p.Target {
	case sysprompt.TargetBase, sysprompt.TargetHost:
	default:
		return fmt.Errorf("target must be base or host, not %q", p.Target)
	}
	switch p.OnMiss {
	case sysprompt.OnMissWarn, sysprompt.OnMissSkip:
	default:
		return fmt.Errorf("on_miss must be warn or skip, not %q", p.OnMiss)
	}
	switch p.Mode {
	case sysprompt.ModePatch:
		if p.Text != "" || p.Path != "" || p.Git != "" {
			return errors.New("a patch takes no text, path or git; list its operations under patch")
		}
		if len(p.Patch) == 0 {
			return errors.New("mode patch needs operations under patch")
		}
		for i, op := range p.Patch {
			if err := op.Validate(); err != nil {
				return fmt.Errorf("patch operation %d: %w", i+1, err)
			}
		}
	case sysprompt.ModeAppend, sysprompt.ModePrepend, sysprompt.ModeReplace:
		if len(p.Patch) > 0 {
			return fmt.Errorf("mode %s takes text, not patch; set mode: patch", p.Mode)
		}
		if p.Text != "" && (p.Path != "" || p.Git != "") {
			return errors.New("give text or path, not both")
		}
		if p.Text == "" && p.Path == "" {
			return fmt.Errorf("mode %s needs text or path", p.Mode)
		}
		if _, err := p.Read(); err != nil {
			return err
		}
	default:
		return fmt.Errorf("mode must be append, prepend, replace or patch, not %q", p.Mode)
	}
	return nil
}

// Edit is the definition as the edit sysprompt applies, its text already read.
func (p SystemPrompt) Edit(id ID, text string) sysprompt.Edit {
	return sysprompt.Edit{
		ID:     string(id),
		Target: p.Target,
		Mode:   p.Mode,
		Text:   text,
		Patch:  p.Patch,
		Order:  p.Order,
		OnMiss: p.OnMiss,
	}
}

// SystemPromptEdits lists the selected system prompt edits, their text read, in no particular
// order (sysprompt.For sorts them). An edit whose file changed since resolution fails.
func (s *Snapshot) SystemPromptEdits() ([]sysprompt.Edit, error) {
	edits := []sysprompt.Edit{}
	for _, r := range s.Resources {
		if r.Kind != ResourceSystemPrompt {
			continue
		}
		p, defined := s.Config.SystemPrompts[r.ID]
		if !defined {
			continue
		}
		text, err := p.Read()
		if err != nil {
			return nil, fmt.Errorf("system prompt %s: %w", r.ID, err)
		}
		if expected, ok := s.SystemPromptHashes[r.ID]; ok && Digest(text) != expected {
			return nil, fmt.Errorf("system prompt %s changed while preparing launch; retry", r.ID)
		}
		edits = append(edits, p.Edit(r.ID, text))
	}
	return edits, nil
}

// MCPSystemPromptServers lists the selected MCP servers serving system prompt edits, sorted.
func (s *Snapshot) MCPSystemPromptServers() []ID {
	ids := []ID{}
	for _, r := range s.Resources {
		if r.Kind == "mcp" && s.Config.MCP[r.ID].SystemPrompts {
			ids = append(ids, r.ID)
		}
	}
	return ids
}
