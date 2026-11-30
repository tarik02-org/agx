package daemon

import (
	"context"
	"maps"
	"net/url"
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/tarik02-org/agx/internal/config"
)

// Headers carrying the launch context an HTTP MCP server asks for with context.
const (
	cwdHeader       = "X-Agx-Cwd"
	gitRemoteHeader = "X-Agx-Git-Remote"
	sessionHeader   = "X-Agx-Session"
)

// withContextHeaders adds the context headers an HTTP server asks for, of launch, empty outside
// one, in directory. The definition's own header map is shared with the snapshot, so it is
// copied, not changed.
func withContextHeaders(definition config.MCPServer, directory, launch string) config.MCPServer {
	asked := definition.Context
	if asked == (config.MCPContext{}) || definition.Transport != "http" {
		return definition
	}
	headers := maps.Clone(definition.Headers)
	if headers == nil {
		headers = map[string]config.Value{}
	}
	if asked.Cwd && directory != "" {
		headers[cwdHeader] = config.Value{Literal: encodeURIComponent(directory)}
	}
	if asked.GitRemote && directory != "" {
		if remote := gitRemote(directory); remote != "" {
			headers[gitRemoteHeader] = config.Value{Literal: encodeURIComponent(remote)}
		}
	}
	if asked.Session && launch != "" {
		headers[sessionHeader] = config.Value{Literal: launch}
	}
	definition.Headers = headers
	return definition
}

// gitRemote is the URL of directory's origin remote, else of its first remote, without the
// credentials an http(s) remote may embed; empty outside a repository or without remotes.
func gitRemote(directory string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "git", "-C", directory, "remote").Output()
	if err != nil {
		return ""
	}
	names := strings.Fields(string(out))
	if len(names) == 0 {
		return ""
	}
	name := names[0]
	if slices.Contains(names, "origin") {
		name = "origin"
	}
	out, err = exec.CommandContext(ctx, "git", "-C", directory, "remote", "get-url", name).Output()
	if err != nil {
		return ""
	}
	remote := strings.TrimSpace(string(out))
	// ssh remotes name an account, not a credential, and keep it.
	if u, err := url.Parse(remote); err == nil && u.User != nil && (u.Scheme == "http" || u.Scheme == "https") {
		u.User = nil
		remote = u.String()
	}
	return remote
}

// encodeURIComponent escapes s as JavaScript's encodeURIComponent does: every byte of its UTF-8
// form except letters, digits and -_.!~*'().
func encodeURIComponent(s string) string {
	var b strings.Builder
	const hex = "0123456789ABCDEF"
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case 'a' <= c && c <= 'z', 'A' <= c && c <= 'Z', '0' <= c && c <= '9',
			strings.IndexByte("-_.!~*'()", c) >= 0:
			b.WriteByte(c)
		default:
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&15])
		}
	}
	return b.String()
}
