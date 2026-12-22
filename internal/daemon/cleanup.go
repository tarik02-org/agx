package daemon

import (
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/mcpsysprompts"
	"github.com/tarik02-org/agx/internal/promptcapture"
)

// sweep removes the launch files, older than started, of launches the daemon does not hold.
func (s *Server) sweep(started time.Time) {
	root := filepath.Join(s.paths.Cache, "launches")
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		owner, err := os.ReadFile(filepath.Join(root, entry.Name(), "configuration"))
		if err != nil || string(owner) != s.paths.Config {
			continue
		}
		s.mu.Lock()
		held := s.launches[entry.Name()] != nil
		s.mu.Unlock()
		if info, err := entry.Info(); err == nil && !held && info.ModTime().Before(started) {
			_ = os.RemoveAll(filepath.Join(root, entry.Name()))
		}
	}
}

// cacheLeftovers are the name prefixes of what interrupted writes and installations leave, by
// cache subdirectory.
var cacheLeftovers = map[string][]string{
	".":                               {".agx-"},
	"sessions":                        {".agx-"},
	"packages":                        {".install-", ".inspect-"},
	filepath.Join("packages", "pins"): {".agx-"},
	"native":                          {".plugin-"},
	filepath.Join("native", "marketplace", ".agents", "plugins"): {".agx-"},
}

// abandonedCacheEntry is the age past which a staged cache entry was left by a process that
// stopped before finishing it.
const abandonedCacheEntry = time.Hour

// cleanCache removes the artifact directories launches no longer use, and what interrupted
// writes and installations left in the cache.
func (s *Server) cleanCache(now time.Time) {
	adapters.RemoveUnusedArtifacts(s.paths.Cache, now)
	mcpskills.NewStore(s.paths.Cache).RemoveUnused(now)
	mcpinstructions.NewStore(s.paths.Cache).RemoveUnused(now)
	mcpsysprompts.NewStore(s.paths.Cache).RemoveUnused(now)
	promptcapture.NewStore(s.paths.Cache).RemoveUnused(now)
	for sub, prefixes := range cacheLeftovers {
		dir := filepath.Join(s.paths.Cache, sub)
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !slices.ContainsFunc(prefixes, func(p string) bool { return strings.HasPrefix(entry.Name(), p) }) {
				continue
			}
			if info, err := entry.Info(); err == nil && now.Sub(info.ModTime()) > abandonedCacheEntry {
				_ = os.RemoveAll(filepath.Join(dir, entry.Name()))
			}
		}
	}
}

// prune must be called with s.mu held.
func (s *Server) prune(now time.Time) {
	cutoff := now.Add(-historyRetention)
	for id, l := range s.launches {
		if !active(l.view.State) && l.ended.Before(cutoff) {
			delete(s.launches, id)
			if l.view.State == v1.Launch_STATE_EXPIRED {
				go s.release(id, nil)
			}
		}
	}
}

// abandonedTemporary matches the temporary files securefs.WritePrivate creates; one that outlives its
// write was left by a process killed mid-write.
var abandonedTemporary = regexp.MustCompile(`^\.agx-[0-9]+$`)

// removeAbandonedTemporaries deletes temporary files in dir that a killed process left. Commands
// write launch records there too, so only files older than any write could take are removed.
func removeAbandonedTemporaries(dir string, now time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !abandonedTemporary.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil || now.Sub(info.ModTime()) < 10*time.Minute {
			continue
		}
		if err := os.Remove(filepath.Join(dir, entry.Name())); err == nil {
			slog.Info("removed a file an interrupted write left", "file", filepath.Join(dir, entry.Name()))
		}
	}
}
