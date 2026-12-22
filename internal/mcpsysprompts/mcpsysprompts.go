// Package mcpsysprompts fetches the system prompt edits MCP servers with system_prompts: true
// serve, as agx hub does, keeps them in the cache, adds them to a launch as selected edits, and
// pushes servers the default prompts launches capture.
package mcpsysprompts

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/launchcontext"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/promptcapture"
	"github.com/tarik02-org/agx/internal/securefs"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

const (
	// Header, sent as 1, shows agx's own sessions URI and PutTool, which harness sessions do
	// not see.
	Header = "X-Agx-System-Prompts"
	// URI is the resource a server serves its edits as.
	URI = "agx-hub://system-prompts"
	// PutTool takes a captured default prompt.
	PutTool = "hub_put_system_prompt"
)

// unusedEntries is how long the entry of a server definition no launch fetched is kept.
const unusedEntries = 30 * 24 * time.Hour

// Served is an edit as a server serves it.
type Served struct {
	ID     string           `json:"id"`
	Name   string           `json:"name,omitempty"`
	Target sysprompt.Target `json:"target"`
	Mode   sysprompt.Mode   `json:"mode"`
	Text   string           `json:"text"`
	Patch  []sysprompt.Op   `json:"patch"`
	Order  int              `json:"order"`
	OnMiss sysprompt.OnMiss `json:"on_miss"`
}

// valid reports whether agx can apply the edit.
func (s Served) valid() bool {
	if s.ID == "" {
		return false
	}
	switch s.Target {
	case sysprompt.TargetBase, sysprompt.TargetHost:
	default:
		return false
	}
	switch s.OnMiss {
	case "", sysprompt.OnMissWarn, sysprompt.OnMissSkip:
	default:
		return false
	}
	switch s.Mode {
	case sysprompt.ModeAppend, sysprompt.ModePrepend, sysprompt.ModeReplace:
		return true
	case sysprompt.ModePatch:
		for _, op := range s.Patch {
			if op.Validate() != nil {
				return false
			}
		}
		return true
	}
	return false
}

func header() http.Header {
	h := http.Header{}
	h.Set(Header, "1")
	return h
}

// Parse reads the body of URI, leaving out edits agx cannot apply.
func Parse(body []byte) ([]Served, error) {
	var served struct {
		Edits []Served `json:"edits"`
	}
	if err := json.Unmarshal(body, &served); err != nil {
		return nil, fmt.Errorf("%s: %w", URI, err)
	}
	out := []Served{}
	for _, e := range served.Edits {
		if e.valid() {
			out = append(out, e)
		}
	}
	return out, nil
}

// Fetch opens a session at endpoint and reads the edits the server serves.
func Fetch(ctx context.Context, client *http.Client, endpoint string) ([]Served, error) {
	body, err := mcpskills.ReadResource(ctx, client, endpoint, header(), URI)
	if err != nil {
		return nil, err
	}
	return Parse(body)
}

// Push sends the server at endpoint a captured default prompt.
func Push(ctx context.Context, client *http.Client, endpoint string, c promptcapture.Captured) error {
	model := c.Model
	if c.Sent != "" {
		model = c.Sent
	}
	return mcpskills.CallTool(ctx, client, endpoint, header(), PutTool, map[string]string{
		"harness": launchcontext.HarnessName(c.Harness),
		"version": c.Version,
		"model":   model,
		"text":    c.Text,
	})
}

// Entry is what the cache knows of one server's edits.
type Entry struct {
	Server config.ID `json:"server"`
	// Fetched is when the edits were last read; zero until a fetch succeeds.
	Fetched time.Time `json:"fetched,omitzero"`
	// Attempted is when the last fetch ended, and Error why it failed; empty after a success.
	Attempted time.Time `json:"attempted,omitzero"`
	Error     string    `json:"error,omitempty"`
	// NeedsLogin marks an Error a login fixes.
	NeedsLogin bool     `json:"needs_login,omitempty"`
	Edits      []Served `json:"edits"`
}

// Store keeps fetched edits under the cache directory, an entry per server definition.
type Store struct{ dir string }

func NewStore(cache string) Store { return Store{dir: filepath.Join(cache, "mcp-system-prompts")} }

// path names a server's entry after its definition, so an edited server starts over.
func (s Store) path(id config.ID, definition config.MCPServer) string {
	definition.Source = config.Source{}
	return filepath.Join(s.dir, config.Digest([]any{id, definition})[:32]+".json")
}

// Load reads the entry of server id under definition; ok is false when it was never fetched.
func (s Store) Load(id config.ID, definition config.MCPServer) (Entry, bool) {
	b, err := os.ReadFile(s.path(id, definition))
	if err != nil {
		return Entry{Server: id}, false
	}
	var e Entry
	if json.Unmarshal(b, &e) != nil || e.Server != id {
		return Entry{Server: id}, false
	}
	return e, true
}

// Save records the outcome of fetching server id's edits at now. A failure keeps the edits of the
// last success, which launches go on using.
func (s Store) Save(
	id config.ID,
	definition config.MCPServer,
	edits []Served,
	fetchErr error,
	needsLogin bool,
	now time.Time,
) (Entry, error) {
	e, _ := s.Load(id, definition)
	e.Server, e.Attempted = id, now
	if fetchErr != nil {
		e.Error, e.NeedsLogin = fetchErr.Error(), needsLogin
	} else {
		e.Fetched, e.Error, e.NeedsLogin, e.Edits = now, "", false, edits
	}
	return e, securefs.WriteCacheJSON(s.path(id, definition), e)
}

// RemoveUnused deletes the entries of definitions no launch fetched for a month.
func (s Store) RemoveUnused(now time.Time) {
	entries, _ := os.ReadDir(s.dir)
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil && now.Sub(info.ModTime()) > unusedEntries {
			_ = os.Remove(filepath.Join(s.dir, entry.Name()))
		}
	}
}

// ID is the ID of edit id served by server.
func ID(server config.ID, id string) config.ID { return server + "/" + config.ID(id) }

// With returns snapshot with the edits its servers serve, from entries, which hold the servers
// fetched at least once, selected as <server>/<id>. The snapshot keeps its ID, as with fetched
// skills.
func With(snapshot *config.Snapshot, entries map[config.ID]Entry) *config.Snapshot {
	servers := snapshot.MCPSystemPromptServers()
	if len(servers) == 0 || len(entries) == 0 {
		return snapshot
	}
	out := *snapshot
	c := *snapshot.Config
	c.SystemPrompts = make(map[config.ID]config.SystemPrompt, len(snapshot.Config.SystemPrompts))
	for id, p := range snapshot.Config.SystemPrompts {
		c.SystemPrompts[id] = p
	}
	out.Config = &c
	out.Resources = append([]config.Resource(nil), snapshot.Resources...)
	for _, server := range servers {
		entry, ok := entries[server]
		if !ok {
			continue
		}
		source := config.Source{Path: snapshot.Config.MCP[server].URL}
		for _, e := range entry.Edits {
			id := ID(server, e.ID)
			if _, taken := c.SystemPrompts[id]; taken {
				continue
			}
			c.SystemPrompts[id] = config.SystemPrompt{
				Target: e.Target,
				Mode:   e.Mode,
				Text:   e.Text,
				Patch:  e.Patch,
				Order:  e.Order,
				OnMiss: cmp.Or(e.OnMiss, sysprompt.OnMissWarn),
				MCP:    server,
				Source: source,
			}
			out.Resources = append(out.Resources, config.Resource{Kind: config.ResourceSystemPrompt, ID: id})
		}
	}
	return &out
}
