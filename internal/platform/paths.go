package platform

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"iter"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/adrg/xdg"
)

// Paths locates agx's files. State holds data worth keeping when the cache is wiped, and is the
// daemon's identity: one state directory has one daemon, bound to one root configuration. Runtime
// holds that daemon's discovery, lock, and log files under the cache.
type Paths struct {
	Config, Cache, Runtime, State string
	canonicalConfig               string
}

func DefaultPaths() (Paths, error) {
	p := Paths{Config: defaultConfig(), Cache: defaultCache()}
	// These explicit overrides also allow isolated, bounded verification runs.
	if value := os.Getenv("AGX_CONFIG"); value != "" {
		p.Config = value
	}
	if value := os.Getenv("AGX_CACHE"); value != "" {
		p.Cache = value
	}
	for _, value := range []string{p.Config, p.Cache} {
		if !filepath.IsAbs(value) {
			return Paths{}, fmt.Errorf(
				"configuration and cache paths must be absolute; check AGX_CONFIG, AGX_CACHE, XDG_CONFIG_HOME, and XDG_CACHE_HOME",
			)
		}
	}
	return p, nil
}

func defaultConfig() string { return filepath.Join(xdg.ConfigHome, "agx", "agx.yaml") }

func defaultCache() string { return filepath.Join(xdg.CacheHome, "agx") }

// DefaultConfig is the default root configuration, spelled as Derive spells Config, whatever
// AGX_CONFIG names.
func DefaultConfig() (string, error) { return CanonicalFile(defaultConfig()) }

// Derive sets State and Runtime. State is AGX_STATE when set; a cache other than the default keeps
// its state beside it, so a run isolated by AGX_CACHE or --cache stays isolated. Runtime is named
// after the state directory, whose daemon it belongs to.
// It also spells Config and State as the filesystem does, so that a daemon and its callers do not
// tell apart spellings of one file (case, or a Windows short name). A root that is a link keeps
// its own path: see CanonicalFile.
func (p *Paths) Derive() error {
	cache, err := filepath.Abs(p.Cache)
	if err != nil {
		return err
	}
	p.Cache = cache
	// Canonicalization walks the filesystem; repeated derivation of one root need not.
	if p.Config != p.canonicalConfig {
		p.Config, err = CanonicalFile(p.Config)
		if err != nil {
			return err
		}
		p.canonicalConfig = p.Config
	}
	state := filepath.Join(xdg.StateHome, "agx")
	switch value := os.Getenv("AGX_STATE"); {
	case value != "":
		if !filepath.IsAbs(value) {
			return fmt.Errorf("AGX_STATE must be an absolute path")
		}
		state = value
	case filepath.Clean(p.Cache) != filepath.Clean(defaultCache()):
		state = filepath.Join(p.Cache, "state")
	}
	if p.State, err = Canonical(state); err != nil {
		return err
	}
	hash := sha256.Sum256([]byte(p.State))
	p.Runtime = filepath.Join(p.Cache, "runtime", hex.EncodeToString(hash[:6]))
	return nil
}

// BoundError is a root configuration used with the state directory of another.
type BoundError struct {
	// State is the state directory, Bound the configuration it belongs to, and Config the one used.
	State, Bound, Config string
}

func (e *BoundError) Error() string {
	return fmt.Sprintf(
		"state directory %s belongs to configuration %s; to use %s, give it its own state directory "+
			"with AGX_STATE, and its own cache with AGX_CACHE to keep it fully apart",
		e.State, e.Bound, e.Config,
	)
}

func Canonical(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	// Resolve the existing prefix as scopes may name directories not created yet, or
	// ones this process may not read, such as a home directory seen from a build sandbox.
	suffix := []string{}
	for {
		real, err := filepath.EvalSymlinks(abs)
		if err == nil {
			real = ActualCase(real)
			for i := len(suffix) - 1; i >= 0; i-- {
				real = filepath.Join(real, suffix[i])
			}
			return filepath.Clean(real), nil
		}
		if !os.IsNotExist(err) && !os.IsPermission(err) {
			return "", err
		}
		parent := filepath.Dir(abs)
		if parent == abs {
			return "", err
		}
		suffix = append(suffix, filepath.Base(abs))
		abs = parent
	}
}

// CanonicalFile spells a file's directory canonically and keeps the file's own name, without
// following a link the file is. A configuration root linked from elsewhere, such as the Nix
// store, stays one root whatever it points at, with its fragments beside the link.
func CanonicalFile(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	dir, err := Canonical(filepath.Dir(abs))
	if err != nil {
		return "", err
	}
	return ActualCase(filepath.Join(dir, filepath.Base(abs))), nil
}

// PathCandidates yields PATH positions and executable candidates in search order.
func PathCandidates(name string) iter.Seq2[int, string] {
	return func(yield func(int, string) bool) {
		extensions := []string{""}
		if runtime.GOOS == "windows" {
			extensions = strings.Split(os.Getenv("PATHEXT"), ";")
		}
		for i, dir := range filepath.SplitList(os.Getenv("PATH")) {
			if dir == "" {
				continue
			}
			for _, ext := range extensions {
				if !yield(i, filepath.Join(dir, name+ext)) {
					return
				}
			}
		}
	}
}
