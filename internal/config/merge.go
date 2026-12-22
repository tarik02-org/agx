package config

import (
	"cmp"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/securefs"
)

// merger merges one file: a configuration fragment, or a package manifest under its namespace.
type merger struct {
	c        *Config
	at       positions
	path     string
	base     string
	ns       string
	manifest bool
}

// prior describes an existing definition with the ID being merged.
type prior struct {
	exists, inline bool
	source         Source
}

func (c *Config) merge(d Document, at positions, path, ns string, manifest bool) error {
	m := &merger{c: c, at: at, path: path, base: filepath.Dir(path), ns: ns, manifest: manifest}
	if c.rootDefinitions == nil {
		c.rootDefinitions = map[string]bool{}
	}
	for _, id := range sortedKeys(d.Packages) {
		p := d.Packages[id]
		name := qualify(ns, id)
		at := m.at.at(string(KindPackages), string(id))
		existing, exists := c.Packages[name]
		if apply, err := m.conflict(
			KindPackages,
			name,
			prior{exists: exists, source: existing.Source},
			p.Override,
			false,
			at,
		); err != nil {
			return err
		} else if !apply {
			continue
		}
		if err := m.placePackage(name, &p, at); err != nil {
			return err
		}
		c.Packages[name] = p
	}
	for _, id := range sortedKeys(d.Skills) {
		if err := m.addSkill(id, d.Skills[id], m.at.at(string(KindSkills), string(id)), false); err != nil {
			return err
		}
	}
	for _, id := range sortedKeys(d.Instructions) {
		if err := m.addInstructions(
			id,
			d.Instructions[id],
			m.at.at(string(KindInstructions), string(id)),
			false,
		); err != nil {
			return err
		}
	}
	for _, id := range sortedKeys(d.SystemPrompts) {
		if err := m.addSystemPrompt(
			id,
			d.SystemPrompts[id],
			m.at.at(string(KindSystemPrompts), string(id)),
			false,
		); err != nil {
			return err
		}
	}
	for _, id := range sortedKeys(d.Secrets) {
		secret := d.Secrets[id]
		name := qualify(ns, id)
		at := m.at.at(string(KindSecrets), string(id))
		existing, exists := c.Secrets[name]
		if existing.Owner != "" {
			return errorAt(
				at, "secret %s conflicts with the auth of MCP server %s, which uses that ID; rename one",
				name,
				existing.Owner,
			)
		}
		if apply, err := m.conflict(
			KindSecrets,
			name,
			prior{exists: exists, source: existing.Source},
			secret.Override,
			false,
			at,
		); err != nil {
			return err
		} else if !apply {
			continue
		}
		secret.Source = at
		if err := m.placeSecret(&secret); err != nil {
			return errorAt(at, "secret %s: %w", name, err)
		}
		c.Secrets[name] = secret
	}
	for _, id := range sortedKeys(d.MCP) {
		if err := m.addMCP(id, d.MCP[id], m.at.at(string(KindMCPServers), string(id)), false); err != nil {
			return err
		}
	}
	for _, id := range sortedKeys(d.Bundles) {
		b := d.Bundles[id]
		name := qualify(ns, id)
		at := m.at.at(string(KindBundles), string(id))
		existing, exists := c.Bundles[name]
		if apply, err := m.conflict(
			KindBundles,
			name,
			prior{exists: exists, source: existing.Source},
			b.Override,
			false,
			at,
		); err != nil {
			return err
		} else if !apply {
			continue
		}
		selection, err := m.selection(b.SelectionSpec)
		if err != nil {
			return err
		}
		c.Bundles[name] = Bundle{Selection: selection, Source: at}
	}
	for i, s := range d.Scopes {
		at := m.at.at("scopes", strconv.Itoa(i))
		directory := ""
		if s.Directory != "" {
			var err error
			if directory, err = ScopeDirectory(path, s.Directory); err != nil {
				return errorAt(at, "scope directory %w", err)
			}
		}
		add, err := m.selection(s.Add)
		if err != nil {
			return err
		}
		remove, err := m.selection(s.Remove)
		if err != nil {
			return err
		}
		c.Scopes = append(c.Scopes, Scope{
			Directory: directory, Harnesses: s.Harnesses, Tags: s.Tags, Add: add, Remove: remove, Source: at,
		})
	}
	return m.harnesses(d)
}

// ScopeDirectory canonicalizes a scope directory as written in file.
func ScopeDirectory(file, written string) (string, error) {
	directory, err := ExpandHome(written)
	if err != nil {
		return "", err
	}
	return platform.Canonical(relative(filepath.Dir(file), directory))
}

// conflict decides whether a definition applies. Configuration fragments merge before package
// manifests, so precedence is decided by origin rather than order: a configuration override wins
// over package definitions, and packages can never replace configuration definitions. Inline
// definitions are never replaced, so a reference never silently changes meaning.
func (m *merger) conflict(kind Kind, id ID, p prior, override, inline bool, at Source) (bool, error) {
	label := kind.Label()
	if p.exists && (p.inline || inline) {
		return false, errorAt(
			at, "%s %s is also defined at %s; define it once, under top-level %s:, and reference its ID elsewhere",
			label, id, locate(p.source), kind,
		)
	}
	key := string(kind) + "\x00" + string(id)
	rootOverride, fromRoot := m.c.rootDefinitions[key]
	if m.manifest && fromRoot {
		if rootOverride {
			return false, nil
		}
		return false, errorAt(
			at,
			"package definition %s conflicts with configuration at %s; set override: true on the configuration definition",
			id,
			locate(p.source),
		)
	}
	if p.exists && p.source.Local && !at.Local && !m.manifest {
		override = true
	}
	if p.exists && !override {
		return false, errorAt(
			at, "conflicting definition of %s %s, also defined at %s; set override: true",
			label, id, locate(p.source),
		)
	}
	if !m.manifest {
		m.c.rootDefinitions[key] = override
	}
	return true, nil
}

// file resolves a path written in this file: relative to a configuration fragment, with ~
// expanded, or contained in the package root for manifests.
func (m *merger) file(path string) (string, error) {
	if m.manifest {
		if strings.HasPrefix(path, "~") {
			return "", fmt.Errorf("%s: package manifests cannot use home-relative paths", path)
		}
		return securefs.Contained(m.base, path)
	}
	expanded, err := ExpandHome(path)
	if err != nil {
		return "", err
	}
	return relative(m.base, expanded), nil
}

// placeSecret anchors a file or sops secret's file to this file, like a !file path, and places its
// age key like any injected value.
func (m *merger) placeSecret(secret *Secret) error {
	if secret.AgeKey != (Value{}) {
		ageKey, err := m.place(secret.AgeKey)
		if err != nil {
			return err
		}
		secret.AgeKey = ageKey
	}
	if secret.File == "" {
		return nil
	}
	file, err := m.file(secret.File)
	if err != nil {
		return fmt.Errorf("file %s: %w", secret.File, err)
	}
	secret.File = file
	return nil
}

// expand expands ~ in a path that is not resolved against this file.
func (m *merger) expand(path string) (string, error) {
	if m.manifest && strings.HasPrefix(path, "~") {
		return "", fmt.Errorf("%s: package manifests cannot use home-relative paths", path)
	}
	return ExpandHome(path)
}

// place qualifies a value's secret like other references and anchors a !file path to this file;
// package files must stay inside the package, as resource paths do.
func (m *merger) place(v Value) (Value, error) {
	v.Source.Path = m.path
	v.Source.Local = m.at.at().Local
	if v.Source.Local {
		v.Source.Line, v.Source.Column = 0, 0
	}
	if v.Secret != "" {
		v.Secret = qualify(m.ns, v.Secret)
	}
	if v.File != "" {
		file, err := m.file(v.File)
		if err != nil {
			return v, errorAt(v.Source, "!file %s: %w", v.File, err)
		}
		v.File = file
	}
	return v, nil
}

func (m *merger) placePackage(name ID, p *Package, at Source) error {
	p.Source = at
	p.Manifest = m.manifest
	// The lockfile beside a fragment records the unpinned packages it declares.
	p.Lockfile = filepath.Join(m.base, "agx.lock.json")
	p.Local = at.Local
	if p.Local {
		p.Lockfile = ""
	}
	if p.Path != "" {
		var err error
		p.Path, err = m.file(p.Path)
		if err != nil {
			return errorAt(at, "package %s: %w", name, err)
		}
		p.LockPath = slashRel(m.base, p.Path)
	}
	if filepath.IsAbs(p.Subdir) || strings.HasPrefix(filepath.Clean(p.Subdir), "..") {
		return errorAt(at, "invalid subdir for %s", name)
	}
	if p.Git != "" {
		if strings.HasPrefix(p.Git, "-") {
			return errorAt(at, "invalid git source for %s", name)
		}
		transport := gitTransport(p.Git)
		if m.manifest && transport != "https" && transport != "ssh" {
			return errorAt(at, "package %s must use an https, ssh, or scp-style Git source", name)
		}
		if transport == "file" && !strings.HasPrefix(strings.ToLower(p.Git), "file:") {
			git, err := ExpandHome(p.Git)
			if err != nil {
				return errorAt(at, "package %s: %w", name, err)
			}
			p.Git = relative(m.base, git)
			p.LockPath = slashRel(m.base, p.Git)
		}
	}
	return nil
}

// anonymous declares the Git source of a skill or instructions definition as a package. Its ID
// contains a colon, which declared package IDs cannot, and names the resource it holds.
func (m *merger) anonymous(kind string, resource ID, g GitSource, at Source) (ID, error) {
	id := ID(kind + ":" + string(resource))
	p := Package{Git: g.Git, Ref: g.Ref, Hash: g.Hash, Anonymous: true, Parent: ID(m.ns)}
	if err := m.placePackage(id, &p, at); err != nil {
		return "", err
	}
	m.c.Packages[id] = p
	return id, nil
}

// checkoutPath validates a path inside a Git checkout.
func checkoutPath(at Source, kind string, id ID, path string) error {
	if path != "" && (strings.HasPrefix(path, "~") || !filepath.IsLocal(filepath.FromSlash(path))) {
		return errorAt(at, "%s %s: path %s must stay inside the Git checkout", kind, id, path)
	}
	return nil
}

func (m *merger) addSkill(id ID, s Skill, at Source, inline bool) error {
	name := qualify(m.ns, id)
	existing, exists := m.c.Skills[name]
	if apply, err := m.conflict(
		KindSkills,
		name,
		prior{exists, existing.Inline, existing.Source},
		s.Override,
		inline,
		at,
	); err != nil ||
		!apply {
		return err
	}
	if s.Generated() && s.Name == "" {
		s.Name = string(name)[strings.LastIndex(string(name), "/")+1:]
		if !skillNamePattern.MatchString(s.Name) || len(s.Name) > maxSkillName {
			return errorAt(
				at,
				"skill %s: name %q must be lowercase letters, digits, and single hyphens, at most %d characters; set name",
				name,
				s.Name,
				maxSkillName,
			)
		}
	}
	for key, f := range s.Files {
		f.Directory = strings.HasSuffix(f.Path, "/") || strings.HasSuffix(f.Path, `\`)
		s.Files[key] = f
	}
	if err := checkSkillFiles(name, s.Files); err != nil {
		return errorAt(at, "%w", err)
	}
	// A replaced definition takes its anonymous package with it.
	if existing.Package != "" {
		delete(m.c.Packages, existing.Package)
	}
	s.Package = ""
	var err error
	switch {
	case s.Git != "":
		if err := checkoutPath(at, "skill", name, s.Path); err != nil {
			return err
		}
		s.Package, err = m.anonymous("skill", name, s.GitSource, at)
	case s.Generated():
		for _, key := range sortedKeys(s.Files) {
			f := s.Files[key]
			if f.Path == "" {
				continue
			}
			if f.Path, err = m.file(f.Path); err != nil {
				return errorAt(at, "skill %s: files %s: %w", name, key, err)
			}
			s.Files[key] = f
		}
	default:
		if s.Path, err = m.file(s.Path); err != nil {
			err = errorAt(at, "skill %s: %w", name, err)
		}
	}
	if err != nil {
		return err
	}
	s.Inline, s.Override, s.Source = inline, false, at
	m.c.Skills[name] = s
	return nil
}

func (m *merger) addInstructions(id ID, i Instructions, at Source, inline bool) error {
	name := qualify(m.ns, id)
	existing, exists := m.c.Instructions[name]
	if apply, err := m.conflict(
		KindInstructions,
		name,
		prior{exists, existing.Inline, existing.Source},
		i.Override,
		inline,
		at,
	); err != nil ||
		!apply {
		return err
	}
	if existing.Package != "" {
		delete(m.c.Packages, existing.Package)
	}
	i.Package = ""
	var err error
	switch {
	case i.Git != "":
		if err := checkoutPath(at, "instructions", name, i.Path); err != nil {
			return err
		}
		i.Package, err = m.anonymous("instructions", name, i.GitSource, at)
	case i.Path != "":
		if i.Path, err = m.file(i.Path); err != nil {
			err = errorAt(at, "instructions %s: %w", name, err)
		}
	}
	if err != nil {
		return err
	}
	i.Inline, i.Override, i.Source = inline, false, at
	m.c.Instructions[name] = i
	return nil
}

func (m *merger) addMCP(id ID, server MCPServer, at Source, inline bool) error {
	c := m.c
	name := qualify(m.ns, id)
	if name == AgxMCP {
		return errorAt(at, "MCP server agx is reserved for the built-in agx server")
	}
	existing, exists := c.MCP[name]
	if apply, err := m.conflict(
		KindMCPServers,
		name,
		prior{exists, existing.Inline, existing.Source},
		server.Override,
		inline,
		at,
	); err != nil ||
		!apply {
		return err
	}
	server.Source, server.Inline, server.Override = at, inline, false
	transport := "stdio"
	if server.URL != "" {
		transport = "http"
	}
	server.Transport = transport
	server.Load = cmp.Or(server.Load, LoadNative)
	if server.Share.Type == ShareNone {
		if server.Share.Idle != nil {
			return errorAt(at, "MCP server %s: share idle needs a share type other than none", name)
		}
		server.Share.Type = ""
	}
	if server.Cwd != "" {
		cwd, err := m.expand(server.Cwd)
		if err != nil {
			return errorAt(at, "MCP server %s: cwd %w", name, err)
		}
		server.Cwd = relative(m.base, cwd)
	}
	if len(server.Command) > 0 && strings.HasPrefix(server.Command[0], "~") {
		command := slices.Clone(server.Command)
		var err error
		if command[0], err = m.expand(command[0]); err != nil {
			return errorAt(at, "MCP server %s: command %w", name, err)
		}
		server.Command = command
	}
	// A replaced definition takes its inline secret with it.
	if previous, ok := c.Secrets[name]; ok && previous.Owner == name {
		delete(c.Secrets, name)
	}
	if server.Auth.Tagged() {
		placed, err := m.place(server.Auth.Value)
		if err != nil {
			return err
		}
		server.Auth.Value = placed
	}
	if transport == "http" && server.Auth == (MCPAuth{}) {
		server.Auth.Inline = &Secret{Kind: "oauth", Implicit: true}
	}
	if server.Auth.Inline != nil {
		// Inline secrets share the ID space of top-level ones, as agx secret addresses both.
		if _, taken := c.Secrets[name]; taken {
			what := "has inline auth"
			if server.Auth.Inline.Implicit {
				what = "logs in on demand under its ID"
			}
			return errorAt(
				at, "MCP server %s %s, but secret %s is defined too; set auth: !secret %s or auth: none, or rename one",
				name,
				what,
				name,
				name,
			)
		}
		secret := *server.Auth.Inline
		secret.Owner = name
		secret.Source = server.Source
		if err := m.placeSecret(&secret); err != nil {
			return errorAt(at, "MCP server %s auth: %w", name, err)
		}
		c.Secrets[name] = secret
		server.Auth.Secret = name
	}
	for _, values := range []map[string]Value{server.Environment, server.Headers} {
		for key, v := range values {
			placed, err := m.place(v)
			if err != nil {
				return err
			}
			values[key] = placed
		}
	}
	c.MCP[name] = server
	return nil
}
