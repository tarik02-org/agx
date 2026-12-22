package config

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/tarik02-org/agx/internal/securefs"
)

type LockedPackage struct {
	Source       Package `json:"source"`
	Revision     string  `json:"revision"`
	Hash         string  `json:"hash"`
	Dependencies []ID    `json:"dependencies"`
}
type Lock struct {
	Version  int                  `json:"version"`
	Packages map[ID]LockedPackage `json:"packages"`
}

// MergePackages merges the declared packages and their dependencies, parents before what they
// declare. locate returns the directory holding a package's content, or "" to leave it out with
// everything it declares; merged receives each merged package with its dependencies.
func (c *Config) MergePackages(
	locate func(ID, Package) (string, error),
	merged func(ID, Package, []ID) error,
) error {
	done := map[ID]bool{}
	var visit func(ID, []ID) error
	visit = func(id ID, chain []ID) error {
		if slices.Contains(chain, id) {
			return fmt.Errorf("package dependency cycle: %v -> %s", chain, id)
		}
		if done[id] {
			return nil
		}
		done[id] = true
		p, ok := c.Packages[id]
		if !ok {
			return fmt.Errorf("unknown package %s", id)
		}
		// What a missing package declares, its dependencies and Git sources, is missing with it.
		if owner, ok := c.missingParent(id, p); ok {
			c.Missing[id] = MissingPackage{Root: owner}
			return nil
		}
		dir, err := locate(id, p)
		if err != nil || dir == "" {
			return err
		}
		deps := []ID{}
		if p.Anonymous {
			err = c.addContent(id, dir)
		} else {
			var d Document
			if d, err = c.AddPackage(id, dir); err == nil {
				deps = c.dependencies(id, d)
			}
		}
		if err != nil {
			return err
		}
		if err := merged(id, p, deps); err != nil {
			return err
		}
		for _, dep := range deps {
			if err := visit(dep, append(chain, id)); err != nil {
				return err
			}
		}
		return nil
	}
	ids := slices.Collect(maps.Keys(c.Packages))
	// Parents merge before what they declare, so a missing parent is known when its declarations
	// come up: named packages by depth, then the Git sources of resources.
	anonymous := func(id ID) int {
		if strings.Contains(string(id), ":") {
			return 1
		}
		return 0
	}
	slices.SortFunc(ids, func(a, b ID) int {
		return cmp.Or(
			cmp.Compare(anonymous(a), anonymous(b)),
			cmp.Compare(strings.Count(string(a), "/"), strings.Count(string(b), "/")),
			cmp.Compare(a, b),
		)
	})
	for _, id := range ids {
		if err := visit(id, nil); err != nil {
			return err
		}
	}
	return nil
}

// missingParent reports the missing package that declared package id: the package of an
// anonymous Git source, or the package whose namespace holds a dependency.
func (c *Config) missingParent(id ID, p Package) (ID, bool) {
	if p.Anonymous && p.Parent != "" {
		if m, ok := c.Missing[p.Parent]; ok {
			return m.Root, true
		}
	}
	if i := strings.LastIndex(string(id), "/"); i > 0 {
		if m, ok := c.Missing[id[:i]]; ok {
			return m.Root, true
		}
	}
	return "", false
}

// AddPackage merges an installed package under its ID and returns its manifest. A package
// without agx.package.yaml declares each directory holding SKILL.md as a skill named after its
// folder, located at that SKILL.md.
func (c *Config) AddPackage(id ID, dir string) (Document, error) {
	manifest := filepath.Join(dir, "agx.package.yaml")
	b, err := os.ReadFile(manifest)
	if !errors.Is(err, fs.ErrNotExist) {
		if err != nil {
			return Document{}, err
		}
		d, positions, err := decode[Document](manifest, b, ManifestSchema, c.builtins)
		if err != nil {
			return d, err
		}
		return d, c.merge(d, positions, manifest, string(id), true)
	}
	d := Document{Skills: map[ID]Skill{}}
	skills, err := FindSkills(dir)
	if err != nil {
		return d, err
	}
	for _, found := range skills {
		if previous, taken := d.Skills[found.ID]; taken {
			return d, fmt.Errorf(
				"package %s: skills %s and %s share the ID %s; add agx.package.yaml to name them",
				dir, previous.Path, found.Path, found.ID,
			)
		}
		d.Skills[found.ID] = Skill{Path: found.Path}
	}
	if err := c.merge(d, positions{"": {Path: manifest, Line: 1, Column: 1}}, manifest, string(id), true); err != nil {
		return d, err
	}
	for name := range d.Skills {
		qualified := qualify(string(id), name)
		if s := c.Skills[qualified]; s.Source.Path == manifest {
			s.Source = Source{Path: filepath.Join(s.Path, "SKILL.md"), Line: 1, Column: 1}
			c.Skills[qualified] = s
		}
	}
	return d, nil
}

// addContent points the resources of an anonymous package at its installed checkout.
func (c *Config) addContent(id ID, dir string) error {
	for name, s := range c.Skills {
		if s.Package != id {
			continue
		}
		path, err := securefs.Contained(dir, filepath.FromSlash(cmp.Or(s.Path, ".")))
		if err != nil {
			return errorAt(s.Source, "skill %s: %w", name, err)
		}
		s.Path = path
		c.Skills[name] = s
	}
	for name, i := range c.Instructions {
		if i.Package != id {
			continue
		}
		path, err := securefs.Contained(dir, filepath.FromSlash(i.Path))
		if err != nil {
			return errorAt(i.Source, "instructions %s: %w", name, err)
		}
		i.Path = path
		c.Instructions[name] = i
	}
	for name, p := range c.SystemPrompts {
		if p.Package != id {
			continue
		}
		path, err := securefs.Contained(dir, filepath.FromSlash(p.Path))
		if err != nil {
			return errorAt(p.Source, "system prompt %s: %w", name, err)
		}
		p.Path = path
		c.SystemPrompts[name] = p
	}
	return nil
}

// dependencies lists the packages a manifest declares, including the anonymous Git sources of its
// resources, and moves those locked with it into its lockfile.
func (c *Config) dependencies(id ID, d Document) []ID {
	lockfile := c.Packages[id].Lockfile
	deps := []ID{}
	for dep := range d.Packages {
		qualified := qualify(string(id), dep)
		// Configuration overrides of a dependency keep their own lockfile.
		if value := c.Packages[qualified]; value.Manifest {
			value.Lockfile = lockfile
			value.Local = c.Packages[id].Local
			c.Packages[qualified] = value
		}
		deps = append(deps, qualified)
	}
	for name, p := range c.Packages {
		if p.Anonymous && p.Parent == id {
			p.Lockfile = lockfile
			p.Local = c.Packages[id].Local
			c.Packages[name] = p
			deps = append(deps, name)
		}
	}
	slices.Sort(deps)
	return deps
}

// PinPath locates the cache record of the content a pinned commit or /nix/store source installed;
// a hash pin names its cache entry directly.
func PinPath(cache string, p Package) string {
	key := Digest(Package{Path: p.Path, Git: p.Git, Ref: p.Ref, Subdir: p.Subdir})
	return filepath.Join(cache, "packages", "pins", key+".json")
}

// pinVersion is the format version of pin records; agx rejects records of other versions.
const pinVersion = 1

type pin struct {
	Version int    `json:"version"`
	Hash    string `json:"hash"`
}

func ReadPin(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var p pin
	if err := securefs.CheckFormat(path, b, pinVersion); err != nil {
		return "", err
	}
	if err := json.Unmarshal(b, &p); err != nil {
		return "", fmt.Errorf("invalid pin record %s; run agx install", path)
	}
	if p.Version != pinVersion || !ValidHash(p.Hash) {
		return "", fmt.Errorf("invalid pin record %s; run agx install", path)
	}
	return p.Hash, nil
}

func WritePin(path, hash string) error {
	return securefs.WriteCacheJSON(path, pin{Version: pinVersion, Hash: hash})
}

// ReadLock reads a portable package lockfile.
func ReadLock(path string) (Lock, error) {
	var lock Lock
	b, err := os.ReadFile(path)
	if err != nil {
		return lock, err
	}
	if err := securefs.CheckFormat(path, b, 1); err != nil {
		return lock, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&lock); err != nil {
		return lock, err
	}
	if lock.Version != 1 || lock.Packages == nil {
		return lock, fmt.Errorf("unsupported lockfile")
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		return lock, fmt.Errorf("trailing lockfile data")
	}
	return lock, nil
}

// TreeHash walks as securefs.CopyTree copies, so a source tree and its materialized copy hash
// identically. Executable bits are excluded because Windows checkouts and umasks cannot
// reproduce them.
func TreeHash(src string) (string, error) {
	h := newTreeHash()
	err := securefs.Walk(src, func(rel string, info fs.FileInfo, content io.Reader) error {
		return h.add(rel, info.Size(), content)
	})
	if err != nil {
		return "", err
	}
	return h.sum(), nil
}

type treeHash struct{ hash.Hash }

func newTreeHash() treeHash { return treeHash{sha256.New()} }

// add hashes one entry of a walk; content is nil for a directory.
func (h treeHash) add(rel string, size int64, content io.Reader) error {
	if content == nil {
		// Directory sizes vary across filesystems; only file bytes matter.
		_, _ = fmt.Fprintf(h, "%s\x00dir\x000\x00", rel)
		return nil
	}
	_, _ = fmt.Fprintf(h, "%s\x00file\x00%d\x00", rel, size)
	_, err := io.Copy(h, content)
	return err
}

func (h treeHash) sum() string { return hex.EncodeToString(h.Sum(nil)) }

// VerifyPackages hashes the installed content of every loaded package again. Loading trusts the
// cache, whose entries installation creates from content it hashed.
func (c *Config) VerifyPackages(cache string) error {
	for _, id := range sortedKeys(c.PackageHashes) {
		hash := c.PackageHashes[id]
		dir := filepath.Join(cache, "packages", hash)
		cached, err := TreeHash(dir)
		if err != nil {
			return fmt.Errorf("package %s cache: %w", id, err)
		}
		if cached != hash {
			return fmt.Errorf("package %s: cache entry %s does not match its content hash", id, dir)
		}
	}
	return nil
}

var contentHashPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

func ValidHash(value string) bool { return contentHashPattern.MatchString(value) }
