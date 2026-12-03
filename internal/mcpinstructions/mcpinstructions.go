// Package mcpinstructions fetches the instructions of MCP servers whose instructions agx
// delivers, keeps them in the cache, and adds them to a launch as instructions entries.
package mcpinstructions

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/securefs"
)

// unusedEntries is how long the entry of a server definition no launch fetched is kept.
const unusedEntries = 30 * 24 * time.Hour

// Fetch initializes a session at endpoint and returns the instructions the server answers with,
// empty when it has none. The endpoint keeps them in its answer, even when it strips them from
// the harness's.
func Fetch(ctx context.Context, client *http.Client, endpoint string) (string, error) {
	header := http.Header{}
	header.Set(mcpruntime.KeepInstructionsHeader, "1")
	result, err := mcpskills.Initialize(ctx, client, endpoint, header)
	if err != nil {
		return "", err
	}
	var initialized struct {
		Instructions string `json:"instructions"`
	}
	if err := json.Unmarshal(result, &initialized); err != nil {
		return "", errors.New("initialize: the result is not an object")
	}
	return initialized.Instructions, nil
}

// Entry is what the cache knows of one server's instructions.
type Entry struct {
	Server config.ID `json:"server"`
	// Fetched is when the instructions were last read; zero until a fetch succeeds.
	Fetched time.Time `json:"fetched,omitzero"`
	// Attempted is when the last fetch ended, and Error why it failed; empty after a success.
	Attempted time.Time `json:"attempted,omitzero"`
	Error     string    `json:"error,omitempty"`
	// NeedsLogin marks an Error a login fixes.
	NeedsLogin   bool   `json:"needs_login,omitempty"`
	Instructions string `json:"instructions"`
}

// Store keeps fetched instructions under the cache directory, an entry per server definition.
type Store struct{ dir string }

func NewStore(cache string) Store { return Store{dir: filepath.Join(cache, "mcp-instructions")} }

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

// Save records the outcome of fetching server id's instructions at now. A failure keeps the
// instructions of the last success, which launches go on using.
func (s Store) Save(
	id config.ID,
	definition config.MCPServer,
	instructions string,
	fetchErr error,
	needsLogin bool,
	now time.Time,
) (Entry, error) {
	e, _ := s.Load(id, definition)
	e.Server, e.Attempted = id, now
	if fetchErr != nil {
		e.Error, e.NeedsLogin = fetchErr.Error(), needsLogin
	} else {
		e.Fetched, e.Error, e.NeedsLogin, e.Instructions = now, "", false, instructions
	}
	return e, securefs.WriteCacheJSON(s.path(id, definition), e)
}

// RemoveUnused deletes the entries of definitions no launch fetched for a month: those of edited
// or removed servers.
func (s Store) RemoveUnused(now time.Time) {
	entries, _ := os.ReadDir(s.dir)
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil && now.Sub(info.ModTime()) > unusedEntries {
			_ = os.Remove(filepath.Join(s.dir, entry.Name()))
		}
	}
}

// With returns snapshot with the instructions entries of its servers filled in from entries,
// which hold the servers fetched at least once. An entry no fetch filled, or whose server has no
// instructions, leaves the launch. The snapshot keeps its ID, as with fetched skills.
func With(snapshot *config.Snapshot, entries map[config.ID]Entry) *config.Snapshot {
	servers := snapshot.MCPInstructionsServers()
	if len(servers) == 0 {
		return snapshot
	}
	out := *snapshot
	c := *snapshot.Config
	c.Instructions = make(map[config.ID]config.Instructions, len(snapshot.Config.Instructions)+len(servers))
	for id, i := range snapshot.Config.Instructions {
		c.Instructions[id] = i
	}
	out.Config = &c
	out.InstructionHashes = make(map[config.ID]string, len(snapshot.InstructionHashes)+len(servers))
	for id, hash := range snapshot.InstructionHashes {
		out.InstructionHashes[id] = hash
	}
	for _, server := range servers {
		id := config.MCPInstructionsID(server)
		entry, ok := entries[server]
		if !ok || entry.Instructions == "" {
			continue
		}
		definition := snapshot.Config.MCP[server]
		c.Instructions[id] = config.Instructions{
			Text:   entry.Instructions,
			Order:  definition.Instructions.Order,
			MCP:    server,
			Source: config.Source{Path: definition.URL},
		}
		out.InstructionHashes[id] = config.Digest(entry.Instructions)
	}
	out.Resources = slices.DeleteFunc(slices.Clone(snapshot.Resources), func(r config.Resource) bool {
		_, defined := c.Instructions[r.ID]
		return r.Kind == "instructions" && !defined
	})
	return &out
}

// Delivered lists the servers of snapshot, as With returned it, whose instructions the launch
// gets from agx.
func Delivered(snapshot *config.Snapshot) map[config.ID]bool {
	delivered := map[config.ID]bool{}
	for _, r := range snapshot.Resources {
		if r.Kind != "instructions" {
			continue
		}
		if i := snapshot.Config.Instructions[r.ID]; i.MCP != "" {
			delivered[i.MCP] = true
		}
	}
	return delivered
}
