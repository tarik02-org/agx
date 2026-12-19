package relay

import (
	"fmt"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// WarnOnce warns of message unless launch l warned of it already.
func (r *Relay) WarnOnce(l *adapters.ThreadLaunch, message string) {
	r.mu.Lock()
	seen := r.seen(l)[message]
	r.seen(l)[message] = true
	r.mu.Unlock()
	if !seen {
		r.Host.Warn(message)
	}
}

// seen is what launch l warned of and which patch operations matched; r.mu is held.
func (r *Relay) seen(l *adapters.ThreadLaunch) map[string]bool {
	if r.warned == nil {
		r.warned = map[*adapters.ThreadLaunch]map[string]bool{}
	}
	if r.warned[l] == nil {
		r.warned[l] = map[string]bool{}
	}
	return r.warned[l]
}

// EditHost applies launch l's host edits to the pieces of text one request adds to the system
// prompt (sysprompt.ApplyPieces): append, prepend and replace change the piece at primary, -1
// for none. A patch operation that changes no piece warns once per launch, and never once it
// changed a piece of an earlier request of the launch's thread.
func (r *Relay) EditHost(l *adapters.ThreadLaunch, pieces []string, primary int) []string {
	edits := sysprompt.For(l.SystemPrompts, sysprompt.TargetHost)
	if len(edits) == 0 || len(pieces) == 0 {
		return pieces
	}
	edited, misses := sysprompt.ApplyPieces(pieces, primary, edits)
	missed := map[string]bool{}
	for _, m := range misses {
		missed[opKey(m.Edit, m.Op)] = true
	}
	warn := []string{}
	r.mu.Lock()
	seen := r.seen(l)
	for _, e := range edits {
		for i := range e.Patch {
			if key := opKey(e.ID, i); !missed[key] {
				seen["matched\x00"+key] = true
			}
		}
	}
	for _, m := range misses {
		key := opKey(m.Edit, m.Op)
		if !seen["matched\x00"+key] && !seen["missed\x00"+key] {
			seen["missed\x00"+key] = true
			warn = append(warn, m.String())
		}
	}
	r.mu.Unlock()
	for _, message := range warn {
		r.Host.Warn(message)
	}
	return edited
}

func opKey(edit string, op int) string { return fmt.Sprintf("%s\x00%d", edit, op) }

// HasHostEdits reports whether launch l edits what a host adds to the system prompt.
func HasHostEdits(l *adapters.ThreadLaunch) bool {
	return len(sysprompt.For(l.SystemPrompts, sysprompt.TargetHost)) > 0
}

// HasBaseEdits reports whether launch l edits the harness's base prompt.
func HasBaseEdits(l *adapters.ThreadLaunch) bool {
	return len(sysprompt.For(l.SystemPrompts, sysprompt.TargetBase)) > 0
}
