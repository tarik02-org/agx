package mcpskills

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/launchcontext"
	"github.com/tarik02-org/agx/internal/securefs"
)

// unusedTrees is how long a skill directory no entry names is kept, for launches that read it.
const unusedTrees = 7 * 24 * time.Hour

// unusedEntries is how long the entry of a server definition no launch fetched is kept.
const unusedEntries = 30 * 24 * time.Hour

// Entry is what the cache knows of one server's skills.
type Entry struct {
	Server config.ID `json:"server"`
	// Fetched is when the skills were last read; zero until a fetch succeeds.
	Fetched time.Time `json:"fetched,omitzero"`
	// Attempted is when the last fetch ended, and Error why it failed; empty after a success.
	Attempted time.Time `json:"attempted,omitzero"`
	Error     string    `json:"error,omitempty"`
	// NeedsLogin marks an Error a login fixes.
	NeedsLogin bool          `json:"needs_login,omitempty"`
	Skills     []CachedSkill `json:"skills"`
}

// CachedSkill is one skill of an Entry, kept as a directory under the cache.
type CachedSkill struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	URI         string `json:"uri"`
	// Tree names the skill's directory, by its content.
	Tree string `json:"tree"`
}

// Store keeps fetched skills under the cache directory: an entry per server definition, and a
// directory per distinct skill content, shared by every entry holding it.
type Store struct{ dir string }

func NewStore(cache string) Store { return Store{dir: filepath.Join(cache, "mcp-skills")} }

// Definition is server id of snapshot as launches in the snapshot's directory send it, which its
// entry is kept under: with the context headers it asks for, since a server may serve other
// skills in another directory, repository or harness, but without the launch's session, which
// would leave every launch an entry of its own. A server asking for no context keeps its
// definition as configured.
func Definition(snapshot *config.Snapshot, id config.ID) config.MCPServer {
	return launchcontext.Headers(snapshot.Config.MCP[id], snapshot.Directory, launchcontext.Of(snapshot, ""))
}

// Sent is what Definition is for the definition a launch's endpoint sends, sent, made of
// definition: definition with the context headers of sent, the session's left out.
func Sent(definition, sent config.MCPServer) config.MCPServer {
	if definition.Context == (config.MCPContext{}) || definition.Transport != "http" {
		return definition
	}
	definition.Headers = maps.Clone(sent.Headers)
	delete(definition.Headers, launchcontext.SessionHeader)
	return definition
}

// key names a server's entry after its definition, so an edited server starts over.
func key(id config.ID, definition config.MCPServer) string {
	definition.Source = config.Source{}
	return config.Digest([]any{id, definition})[:32]
}

func (s Store) entryPath(id config.ID, definition config.MCPServer) string {
	return filepath.Join(s.dir, "servers", key(id, definition)+".json")
}

// Tree is the directory of a skill of an entry.
func (s Store) Tree(skill CachedSkill) string { return filepath.Join(s.dir, "trees", skill.Tree) }

// Load reads the entry of server id under definition; ok is false when it was never fetched.
func (s Store) Load(id config.ID, definition config.MCPServer) (Entry, bool) {
	b, err := os.ReadFile(s.entryPath(id, definition))
	if err != nil {
		return Entry{Server: id}, false
	}
	var e Entry
	if json.Unmarshal(b, &e) != nil || e.Server != id {
		return Entry{Server: id}, false
	}
	return e, true
}

// Save records the outcome of fetching server id's skills at now. A failure keeps the skills of
// the last success, which launches go on using.
func (s Store) Save(
	id config.ID,
	definition config.MCPServer,
	skills []Skill,
	fetchErr error,
	needsLogin bool,
	now time.Time,
) (Entry, error) {
	e, _ := s.Load(id, definition)
	e.Server, e.Attempted = id, now
	if fetchErr != nil {
		e.Error, e.NeedsLogin = fetchErr.Error(), needsLogin
		return e, securefs.WriteCacheJSON(s.entryPath(id, definition), e)
	}
	e.Fetched, e.Error, e.NeedsLogin, e.Skills = now, "", false, []CachedSkill{}
	for _, skill := range skills {
		tree, err := s.writeTree(skill)
		if err != nil {
			return e, err
		}
		e.Skills = append(
			e.Skills,
			CachedSkill{Name: skill.Name, Description: skill.Description, URI: skill.URI, Tree: tree},
		)
	}
	slices.SortFunc(e.Skills, func(a, b CachedSkill) int { return strings.Compare(a.Name, b.Name) })
	return e, securefs.WriteCacheJSON(s.entryPath(id, definition), e)
}

// writeTree writes a skill's files as a directory named by their content, unless it exists.
func (s Store) writeTree(skill Skill) (string, error) {
	files := slices.Clone(skill.Files)
	slices.SortFunc(files, func(a, b File) int { return strings.Compare(a.Path, b.Path) })
	h := sha256.New()
	for _, f := range files {
		b, _ := json.Marshal([]any{f.Path, len(f.Content)})
		h.Write(b)
		h.Write(f.Content)
	}
	name := hex.EncodeToString(h.Sum(nil))[:32]
	parent := filepath.Join(s.dir, "trees")
	dest := filepath.Join(parent, name)
	if _, err := os.Stat(dest); err == nil {
		now := time.Now()
		_ = os.Chtimes(dest, now, now)
		return name, nil
	}
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return "", err
	}
	tmp, err := os.MkdirTemp(parent, ".build-*")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	if err := writeFiles(tmp, files); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dest); err != nil {
		if _, statErr := os.Stat(dest); statErr != nil {
			return "", err
		}
	}
	return name, nil
}

// RemoveUnused deletes skill directories no entry names that were last used before now minus a
// week, and what interrupted writes left.
func (s Store) RemoveUnused(now time.Time) {
	used := map[string]bool{}
	entries, _ := os.ReadDir(filepath.Join(s.dir, "servers"))
	for _, entry := range entries {
		path := filepath.Join(s.dir, "servers", entry.Name())
		// An entry of a definition no launch used for a month belongs to an edited or removed server.
		if info, err := entry.Info(); err == nil && now.Sub(info.ModTime()) > unusedEntries {
			_ = os.Remove(path)
			continue
		}
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var e Entry
		if json.Unmarshal(b, &e) != nil {
			continue
		}
		for _, skill := range e.Skills {
			used[skill.Tree] = true
		}
	}
	trees, _ := os.ReadDir(filepath.Join(s.dir, "trees"))
	for _, tree := range trees {
		info, err := tree.Info()
		if err != nil {
			continue
		}
		age := now.Sub(info.ModTime())
		switch {
		case strings.HasPrefix(tree.Name(), ".build-"):
			if age > time.Hour {
				_ = os.RemoveAll(filepath.Join(s.dir, "trees", tree.Name()))
			}
		case !used[tree.Name()] && age > unusedTrees:
			_ = os.RemoveAll(filepath.Join(s.dir, "trees", tree.Name()))
		}
	}
}

// writeFiles writes files under dir, which they cannot leave.
func writeFiles(dir string, files []File) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	for _, f := range files {
		target := filepath.FromSlash(f.Path)
		if err := root.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return err
		}
		if err := root.WriteFile(target, f.Content, 0o600); err != nil {
			return err
		}
	}
	return nil
}
