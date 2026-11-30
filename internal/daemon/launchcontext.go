package daemon

import (
	"context"
	"errors"
	"log/slog"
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
	cwdHeader         = "X-Agx-Cwd"
	gitRemoteHeader   = "X-Agx-Git-Remote"
	sessionHeader     = "X-Agx-Session"
	harnessHeader     = "X-Agx-Harness"
	harnessNameHeader = "X-Agx-Harness-Name"
	tagsHeader        = "X-Agx-Tags"
)

// launchContext is what context headers describe besides the directory: the launch, with its
// harness, all empty outside one, and the directory's scope tags.
type launchContext struct {
	id string
	// harness is the built-in the definition harnessName resolves to.
	harness, harnessName string
	tags                 []string
}

// snapshotContext is the context of launch id, resolved as snapshot; a launch without a
// snapshot, which serves only threads, has neither harness nor tags.
func snapshotContext(snapshot *config.Snapshot, id string) launchContext {
	lc := launchContext{id: id}
	if snapshot == nil {
		return lc
	}
	lc.tags = snapshot.Tags
	if snapshot.Harness != "" {
		// Resolution of the snapshot already resolved its harness.
		if h, err := snapshot.Config.Harness(snapshot.Harness); err == nil {
			lc.harness, lc.harnessName = h.Builtin, h.Name
		}
	}
	return lc
}

// withContextHeaders adds the context headers an HTTP server asks for, of lc in directory. The
// definition's own header map is shared with the snapshot, so it is copied, not changed. Values
// that may hold any character are percent-encoded, which JavaScript's decodeURIComponent
// reverses, so every header value stays printable ASCII.
func withContextHeaders(definition config.MCPServer, directory string, lc launchContext) config.MCPServer {
	asked := definition.Context
	if asked == (config.MCPContext{}) || definition.Transport != "http" {
		return definition
	}
	headers := maps.Clone(definition.Headers)
	if headers == nil {
		headers = map[string]config.Value{}
	}
	if asked.Cwd && directory != "" {
		headers[cwdHeader] = config.Value{Literal: url.PathEscape(directory)}
	}
	if asked.GitRemote && directory != "" {
		if remote := gitRemote(directory); remote != "" {
			headers[gitRemoteHeader] = config.Value{Literal: url.PathEscape(remote)}
		}
	}
	if asked.Session && lc.id != "" {
		headers[sessionHeader] = config.Value{Literal: lc.id}
	}
	// Harness names are ID segments, already safe in a header.
	if asked.Harness && lc.harness != "" {
		headers[harnessHeader] = config.Value{Literal: lc.harness}
		headers[harnessNameHeader] = config.Value{Literal: lc.harnessName}
	}
	if asked.Tags && len(lc.tags) > 0 {
		encoded := make([]string, len(lc.tags))
		for i, tag := range lc.tags {
			encoded[i] = url.PathEscape(tag)
		}
		headers[tagsHeader] = config.Value{Literal: strings.Join(encoded, ",")}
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
		// Outside a repository git exits with an error, which only means no remote. Git that does
		// not run at all, such as when the daemon's PATH lacks it, is worth reporting.
		var exited *exec.ExitError
		if !errors.As(err, &exited) {
			slog.Warn("cannot read the git remote for context headers", "directory", directory, "error", err)
		}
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
