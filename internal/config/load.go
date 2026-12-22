package config

import (
	"cmp"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/securefs"
)

var (
	validIDSegment   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)
	validEnvironment = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)
)

// DefaultConfig is used when the root configuration file does not exist.
const DefaultConfig = "fragments: [agx.d/*.yaml]\n"

// ReadRoot reads only bootstrap settings, before a daemon can supply managed configuration.
func ReadRoot(root string, builtins Builtins) (RootFile, error) {
	b, err := os.ReadFile(root)
	if errors.Is(err, fs.ErrNotExist) {
		b, err = []byte(DefaultConfig), nil
	}
	if err != nil {
		return RootFile{}, err
	}
	r, _, err := decode[RootFile](root, b, RootSchema, builtins)
	return r, err
}

// Options configures Load.
type Options struct {
	Builtins Builtins
	Local    *Local
	// Cache is the package cache. Without it, Load reads only configuration fragments, without
	// loading packages or validating the result.
	Cache string
	// Inputs, when set, records the files loading read, including after a failure, so callers
	// can skip reloading until one of them changes.
	Inputs *Inputs
}

// ParseLocal decodes and merges a supplied document without reading YAML overlays.
func ParseLocal(root string, local *Local, builtins Builtins) (*Config, error) {
	c := &Config{
		Root:          root,
		Local:         local,
		Packages:      map[ID]Package{},
		Skills:        map[ID]Skill{},
		Instructions:  map[ID]Instructions{},
		SystemPrompts: map[ID]SystemPrompt{},
		MCP:           map[ID]MCPServer{},
		Secrets:       map[ID]Secret{},
		Bundles:       map[ID]Bundle{},
		Harnesses:     map[string]HarnessDefinition{},
		PackageHashes: map[ID]string{},
		builtins:      builtins,
	}
	if local != nil && len(local.Document) > 0 {
		d, at, err := local.decode(root, builtins)
		if err != nil {
			return nil, err
		}
		if err := c.merge(d, at, root, "", false); err != nil {
			return nil, err
		}
	}
	return c, nil
}

func read(root string, builtins Builtins, inputs *Inputs, local *Local) (*Config, error) {
	dir, err := RootDir(root)
	if err != nil {
		return nil, err
	}
	root, err = platform.CanonicalFile(root)
	if err != nil {
		return nil, err
	}
	c, err := ParseLocal(root, local, builtins)
	if err != nil {
		return nil, err
	}
	inputs.file(root)
	b, err := os.ReadFile(root)
	if errors.Is(err, fs.ErrNotExist) {
		b, err = []byte(DefaultConfig), nil
	}
	if err != nil {
		return nil, err
	}
	r, positions, err := decode[RootFile](root, b, RootSchema, builtins)
	if err != nil {
		return nil, err
	}
	c.Daemon = Daemon{
		LeaseSeconds: cmp.Or(r.Daemon.LeaseSeconds, 60),
		RenewSeconds: cmp.Or(r.Daemon.RenewSeconds, 20),
		Autostart:    r.Daemon.Autostart,
		Managed:      r.Daemon.Managed,
	}
	// A glob matching the root, or two entries matching one fragment, load it once.
	seen := map[string]bool{root: true}
	for i, entry := range r.Fragments {
		at := positions.at("fragments", strconv.Itoa(i))
		p, err := ExpandHome(entry)
		if err != nil {
			return nil, errorAt(at, "fragment %w", err)
		}
		p = relative(dir, p)
		files := []string{p}
		if isGlob(entry) {
			if files, err = globFiles(p); err != nil {
				return nil, errorAt(at, "fragment %s: %w", entry, err)
			}
			inputs.glob(p, files)
		} else if _, err := os.Stat(p); errors.Is(err, fs.ErrNotExist) {
			inputs.file(p)
			return nil, errorAt(at, "fragment %s: %s does not exist", entry, p)
		}
		for _, listed := range files {
			path, err := platform.Canonical(listed)
			if err != nil {
				return nil, err
			}
			if seen[path] {
				continue
			}
			seen[path] = true
			// As listed: a link pointed elsewhere is a change, whatever the files it named hold.
			inputs.file(listed)
			b, err := os.ReadFile(path)
			if err != nil {
				return nil, err
			}
			d, positions, err := decode[Document](path, b, FragmentSchema, builtins)
			if err != nil {
				return nil, err
			}
			if err := c.merge(d, positions, path, "", false); err != nil {
				return nil, err
			}
			c.Files = append(c.Files, path)
		}
	}
	c.Files = append(c.Files, root)
	if err := c.validateHarnesses(); err != nil {
		return nil, err
	}
	return c, nil
}

// RootDir is the directory the root's fragments are relative to: the root's own, before resolving
// a link to the root, so a root linked from elsewhere, such as the Nix store, loads the
// fragments beside the link.
func RootDir(root string) (string, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	return platform.Canonical(filepath.Dir(abs))
}

// isGlob reports whether a fragment entry is a pattern rather than a literal path.
func isGlob(path string) bool { return strings.ContainsAny(path, "*?[") }

// Load reads the configuration fragments from root and, given a cache, the installed packages
// they declare, and validates the result.
func Load(root string, opts Options) (*Config, error) {
	inputs, cache := cmp.Or(opts.Inputs, &Inputs{}), opts.Cache
	local := opts.Local
	if local == nil {
		local = EmptyLocal()
	}
	c, err := read(root, opts.Builtins, inputs, local)
	if err != nil || cache == "" {
		return c, err
	}
	c.Missing = map[ID]MissingPackage{}
	// skip leaves a package out because it is not installed; a launch goes on without it.
	skip := func(id ID, format string) (string, error) {
		reason := fmt.Sprintf(format, id) + "; run agx install"
		if p := c.Packages[id]; p.Anonymous {
			kind, resource, _ := strings.Cut(string(id), ":")
			reason = fmt.Sprintf("%s %s: its Git source is not installed; run agx install", kind, resource)
		}
		c.Missing[id] = MissingPackage{Root: id, Reason: reason}
		return "", nil
	}
	locked := map[ID][]ID{}
	installed := func(id ID, p Package) (string, error) {
		hash := p.Hash
		switch {
		case p.Pinned() && hash == "":
			pin := PinPath(cache, p)
			inputs.file(pin)
			var err error
			if hash, err = ReadPin(pin); errors.Is(err, fs.ErrNotExist) {
				return skip(id, "package %s is not installed")
			} else if err != nil {
				return "", fmt.Errorf("package %s: %w", id, err)
			}
		case !p.Pinned():
			if !p.Local {
				inputs.file(p.Lockfile)
			}
			lock, err := c.PackageLock(p)
			var newer *securefs.NewerFormatError
			switch {
			case errors.As(err, &newer):
				return "", err
			case errors.Is(err, fs.ErrNotExist):
				return skip(id, "package %s is not installed")
			case err != nil:
				return "", &SourceError{Path: p.Lockfile, Err: fmt.Errorf("%w; run agx install", err)}
			}
			entry, ok := lock.Packages[id]
			switch {
			case !ok:
				return skip(id, "package %s is not installed")
			case Digest(entry.Source) != Digest(p.LockSource()):
				return skip(id, "package %s changed since it was installed")
			case !ValidHash(entry.Hash):
				return "", fmt.Errorf("invalid cache hash for %s", id)
			}
			hash, locked[id] = entry.Hash, append([]ID{}, entry.Dependencies...)
			slices.Sort(locked[id])
		}
		dir := filepath.Join(cache, "packages", hash)
		inputs.file(dir)
		if _, err := os.Stat(dir); errors.Is(err, fs.ErrNotExist) {
			return skip(id, "package %s is not installed")
		} else if err != nil {
			return "", fmt.Errorf("package %s cache: %w", id, err)
		}
		// Installation renames a hashed copy into place, so an entry that exists is complete.
		c.PackageHashes[id] = hash
		return dir, nil
	}
	merged := func(id ID, p Package, deps []ID) error {
		if expected, ok := locked[id]; ok && !p.Anonymous && Digest(deps) != Digest(expected) {
			return fmt.Errorf("stale dependency lock for %s", id)
		}
		return nil
	}
	if err := c.MergePackages(installed, merged); err != nil {
		return nil, err
	}
	// Definitions whose content is a missing Git source are left out, like a missing package's.
	for name, s := range c.Skills {
		if _, ok := c.Missing[s.Package]; ok && s.Package != "" {
			delete(c.Skills, name)
			continue
		}
		for _, hash := range c.PackageHashes {
			rel, err := filepath.Rel(filepath.Join(cache, "packages", hash), s.Path)
			if !s.Generated() && err == nil && filepath.IsLocal(rel) {
				s.installed = Digest([]string{hash, filepath.ToSlash(rel)})
				c.Skills[name] = s
				break
			}
		}
	}
	for name, i := range c.Instructions {
		if _, ok := c.Missing[i.Package]; ok && i.Package != "" {
			delete(c.Instructions, name)
		}
	}
	for name, p := range c.SystemPrompts {
		if _, ok := c.Missing[p.Package]; ok && p.Package != "" {
			delete(c.SystemPrompts, name)
		}
	}
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return c, nil
}

func slashRel(base, target string) string {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return filepath.ToSlash(target)
	}
	return filepath.ToSlash(rel)
}

func qualify(ns string, id ID) ID {
	if ns == "" {
		return id
	}
	return ID(ns + "/" + string(id))
}

func relative(base, path string) string {
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	return filepath.Join(base, path)
}
