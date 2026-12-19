package config

import (
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

func (c *Config) Validate() error {
	if c.Daemon.LeaseSeconds < 3 || c.Daemon.RenewSeconds < 1 || c.Daemon.RenewSeconds >= c.Daemon.LeaseSeconds {
		return fmt.Errorf("daemon renewal must be positive and shorter than lease (minimum 3 seconds)")
	}
	for _, id := range sortedKeys(c.Skills) {
		r := c.Skills[id]
		// Apply the same symlink rules as hashing and copying, so a valid skill can always be
		// launched. Installation applied them to package content already.
		if r.installed == "" {
			if err := r.tree(func(string, int64, fs.FileMode, io.Reader) error { return nil }); err != nil {
				return errorAt(r.Source, "skill %s: %w", id, err)
			}
		}
		if !r.Generated() {
			if _, err := os.ReadFile(filepath.Join(r.Path, "SKILL.md")); err != nil {
				return errorAt(r.Source, "skill %s: %w", id, err)
			}
		}
	}
	for _, id := range sortedKeys(c.Instructions) {
		r := c.Instructions[id]
		if _, err := r.Read(); err != nil {
			return errorAt(r.Source, "instructions %s: %w", id, err)
		}
	}
	for _, id := range sortedKeys(c.SystemPrompts) {
		p := c.SystemPrompts[id]
		if err := p.validate(); err != nil {
			return errorAt(p.Source, "system prompt %s: %w", id, err)
		}
	}
	for id, secret := range c.Secrets {
		label := "secret " + string(id)
		if secret.Owner != "" {
			label = "MCP server " + string(secret.Owner) + " auth"
		}
		at := secret.Source
		// The schema checks the fields of each kind.
		switch secret.Kind {
		case "sops":
			// The encrypted file belongs to the configuration, so a missing one is an error
			// rather than a runtime state: committing it is what makes the configuration portable.
			info, err := os.Stat(secret.File)
			if err != nil {
				return errorAt(at, "%s: cannot read sops file: %w", label, err)
			}
			if !info.Mode().IsRegular() {
				return errorAt(at, "%s: sops file %s is not a regular file", label, secret.File)
			}
		case "oauth":
			if secret.Issuer != "" {
				if err := validateURL(secret.Issuer); err != nil {
					return errorAt(at, "%s: %w", label, err)
				}
			}
		}
	}
	// checkSecret validates a !secret reference; OAuth tokens need login and refresh per
	// server, so they authenticate only through an HTTP MCP server's auth field.
	checkSecret := func(i Injection) error {
		if i.Value.Secret == "" {
			return nil
		}
		secret, ok := c.Secrets[i.Value.Secret]
		if !ok {
			return errorAt(i.Source, "%s: unknown secret %s", i.Target, i.Value.Secret)
		}
		if secret.Owner != "" {
			return errorAt(
				i.Source, "%s: secret %s is the inline auth of MCP server %s; declare it under secrets: to share it",
				i.Target,
				i.Value.Secret,
				secret.Owner,
			)
		}
		if secret.Kind == "oauth" {
			return errorAt(
				i.Source, "%s: OAuth secret %s can only be an MCP server's auth",
				i.Target,
				i.Value.Secret,
			)
		}
		return nil
	}
	for _, id := range sortedKeys(c.Secrets) {
		secret := c.Secrets[id]
		if !secret.AgeKey.Tagged() {
			continue
		}
		target := "secret " + string(id) + " age_key"
		if secret.Owner != "" {
			target = "MCP server " + string(secret.Owner) + " auth age_key"
		}
		if err := checkSecret(injection(target, secret.AgeKey)); err != nil {
			return err
		}
		// A sops secret whose age key decrypts through itself would never resolve.
		chain := []string{string(id)}
		for next := secret.AgeKey.Secret; next != ""; next = c.Secrets[next].AgeKey.Secret {
			chain = append(chain, string(next))
			if next == id {
				return errorAt(
					secret.AgeKey.Source, "%s: age_key forms a cycle: %s",
					target,
					strings.Join(chain, " -> "),
				)
			}
			if len(chain) > len(c.Secrets) {
				// The chain loops without returning here; that loop reports itself.
				break
			}
		}
	}
	oauthOrigins := map[ID]struct {
		id     ID
		origin string
	}{}
	for _, id := range sortedKeys(c.MCP) {
		server := c.MCP[id]
		at := server.Source
		if server.Transport == "http" {
			if err := validateURL(server.URL); err != nil {
				return errorAt(at, "MCP server %s: %w", id, err)
			}
		}
		if server.Instructions.Enabled {
			if server.Transport != "http" {
				return errorAt(at, "MCP server %s: instructions applies to http servers only", id)
			}
			if _, taken := c.Instructions[MCPInstructionsID(id)]; taken {
				return errorAt(
					at, "MCP server %s: instructions %s already exists; rename it or turn instructions off",
					id,
					MCPInstructionsID(id),
				)
			}
		}
		if server.SystemPrompts && server.Transport != "http" {
			return errorAt(at, "MCP server %s: system_prompts applies to http servers only", id)
		}
		for name := range server.Headers {
			switch strings.ToLower(name) {
			case "authorization", "proxy-authorization", "cookie", "host", "mcp-session-id":
				return errorAt(
					at, "MCP server %s: header %s is managed by agx; use auth for bearer credentials",
					id,
					name,
				)
			}
			switch strings.ToLower(name) {
			case "x-agx-cwd",
				"x-agx-git-remote",
				"x-agx-launch",
				"x-agx-harness",
				"x-agx-harness-definition",
				"x-agx-tags":
				return errorAt(at, "MCP server %s: header %s is sent by agx; use context", id, name)
			case "x-agx-instructions":
				return errorAt(at, "MCP server %s: header %s is managed by agx; use instructions", id, name)
			case "x-agx-system-prompts":
				return errorAt(at, "MCP server %s: header %s is managed by agx; use system_prompts", id, name)
			}
		}
		if ref := server.Auth.Secret; ref != "" {
			secret, ok := c.Secrets[ref]
			switch {
			case !ok:
				return errorAt(at, "MCP server %s: unknown secret %s", id, ref)
			case secret.Owner != "" && secret.Owner != id:
				return errorAt(
					at,
					"MCP server %s: secret %s is the inline auth of MCP server %s; declare it under secrets: to share it",
					id,
					ref,
					secret.Owner,
				)
			case secret.Kind == "oauth":
				// A stored OAuth credential is bound to one server origin.
				origin := strings.ToLower(serverOrigin(server.URL))
				if other, seen := oauthOrigins[ref]; seen && other.origin != origin {
					return errorAt(
						at, "MCP servers %s and %s share OAuth secret %s but have different origins",
						other.id, id, ref,
					)
				}
				oauthOrigins[ref] = struct {
					id     ID
					origin string
				}{id, origin}
			}
		}
		for _, i := range server.Injections(id) {
			if err := checkSecret(i); err != nil {
				return err
			}
		}
	}
	for _, name := range sortedKeys(c.Harnesses) {
		h, err := c.Harness(name)
		if err != nil {
			return err
		}
		for _, i := range h.Injections() {
			if err := checkSecret(i); err != nil {
				return err
			}
		}
	}
	visit := func(Resource, []ID) {}
	for id, b := range c.Bundles {
		if err := c.expand(b.Selection, []ID{id}, visit); err != nil {
			return err
		}
	}
	for _, s := range c.Scopes {
		for _, sel := range []Selection{s.Add, s.Remove} {
			if err := c.expand(sel, nil, visit); err != nil {
				return errorAt(s.Source, "%w", err)
			}
		}
	}
	for name, h := range c.Harnesses {
		for _, s := range h.Selections {
			for _, sel := range []Selection{s.Add, s.Remove} {
				if err := c.expand(sel, nil, visit); err != nil {
					return errorAt(s.Source, "harness %s: %w", name, err)
				}
			}
		}
	}
	return nil
}

func serverOrigin(value string) string {
	u, err := url.Parse(value)
	if err != nil {
		return value
	}
	return u.Scheme + "://" + u.Host
}

func validateURL(value string) error {
	u, err := url.Parse(value)
	if err != nil || u.Host == "" || u.User != nil || u.Fragment != "" {
		return fmt.Errorf("invalid HTTP URL")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return fmt.Errorf("URL must use http or https")
	}
	return nil
}

func validID(id ID) bool {
	for _, segment := range strings.Split(string(id), "/") {
		if !validIDSegment.MatchString(segment) {
			return false
		}
	}
	return true
}

// gitTransport classifies a Git source like Git does: URLs by scheme, transport::address
// remote helpers, scp-style host:path as ssh, and everything else as a local path.
func gitTransport(source string) string {
	if i := strings.Index(source, "://"); i > 0 {
		return strings.ToLower(source[:i])
	}
	if strings.Contains(source, "::") {
		return "helper"
	}
	colon := strings.IndexByte(source, ':')
	slash := strings.IndexAny(source, `/\`)
	// A single character before the colon is a Windows drive letter.
	if colon > 1 && (slash < 0 || colon < slash) {
		return "ssh"
	}
	return "file"
}
