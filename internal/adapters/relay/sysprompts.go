package relay

import (
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// WarnOnce warns of message unless launch l warned of it already, so a patch that misses on
// every turn of a thread warns once.
func (r *Relay) WarnOnce(l *adapters.ThreadLaunch, message string) {
	r.mu.Lock()
	if r.warned == nil {
		r.warned = map[*adapters.ThreadLaunch]map[string]bool{}
	}
	if r.warned[l] == nil {
		r.warned[l] = map[string]bool{}
	}
	seen := r.warned[l][message]
	r.warned[l][message] = true
	r.mu.Unlock()
	if !seen {
		r.Host.Warn(message)
	}
}

// EditHost applies launch l's host edits to text a host added to the system prompt, warning once
// of each miss.
func (r *Relay) EditHost(l *adapters.ThreadLaunch, text string) string {
	edits := sysprompt.For(l.SystemPrompts, sysprompt.TargetHost)
	if len(edits) == 0 {
		return text
	}
	edited, misses := sysprompt.Apply(text, edits)
	for _, m := range misses {
		r.WarnOnce(l, m.String())
	}
	return edited
}

// HasHostEdits reports whether launch l edits what a host adds to the system prompt.
func HasHostEdits(l *adapters.ThreadLaunch) bool {
	return len(sysprompt.For(l.SystemPrompts, sysprompt.TargetHost)) > 0
}

// HasBaseEdits reports whether launch l edits the harness's base prompt.
func HasBaseEdits(l *adapters.ThreadLaunch) bool {
	return len(sysprompt.For(l.SystemPrompts, sysprompt.TargetBase)) > 0
}
