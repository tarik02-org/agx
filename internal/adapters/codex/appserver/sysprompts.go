package appserver

import (
	"context"
	"fmt"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/adapters/relay"
)

// base applies a new thread's base edits: a replacement becomes the request's baseInstructions,
// for the model it names or Codex's configured one, and appends are returned to join the
// developer instructions, as Codex has no append to its base prompt. A host that sets
// baseInstructions itself keeps them.
func base(ctx context.Context, r *relay.Relay, params *relay.Object, l *adapters.ThreadLaunch) string {
	if theirs, ok := params.String("baseInstructions"); ok && theirs != "" {
		r.WarnOnce(
			l,
			"the host sets the codex thread's base instructions itself; base system prompt edits do not apply",
		)
		return ""
	}
	model, _ := params.String("model")
	plan, err := r.Host.BasePrompt(ctx, *l, model)
	if err != nil {
		r.WarnOnce(l, fmt.Sprintf("cannot apply base system prompt edits to a codex thread: %v", err))
		return ""
	}
	if plan.Replaced {
		params.Set("baseInstructions", relay.Encode(plan.Replace))
	}
	return plan.Append
}

// editCollaboration applies host edits to the developer instructions of a request's
// collaboration mode, when it sets them as text.
func editCollaboration(r *relay.Relay, params *relay.Object, l *adapters.ThreadLaunch) bool {
	if !relay.HasHostEdits(l) {
		return false
	}
	mode, ok := params.Object("collaborationMode")
	if !ok {
		return false
	}
	settings, ok := mode.Object("settings")
	if !ok {
		return false
	}
	theirs, ok := settings.String("developer_instructions")
	if !ok || theirs == "" {
		return false
	}
	settings.Set("developer_instructions", relay.Encode(r.EditHost(l, theirs)))
	mode.Set("settings", settings.Marshal())
	params.Set("collaborationMode", mode.Marshal())
	return true
}

// editContext applies host edits to the value of each application entry of a turn's
// additionalContext, which a host such as T3 Code adds to the conversation as its own guidance.
func editContext(r *relay.Relay, params *relay.Object, l *adapters.ThreadLaunch) bool {
	if !relay.HasHostEdits(l) {
		return false
	}
	raw, ok := params.Get("additionalContext")
	if !ok {
		return false
	}
	entries, ok := relay.Parse(raw)
	if !ok || len(entries) == 0 {
		return false
	}
	changed := false
	for i, field := range entries {
		value := field.Value
		entry, ok := relay.Parse(value)
		if kind, _ := entry.String("kind"); ok && kind == "application" {
			if text, ok := entry.String("value"); ok && text != "" {
				entry.Set("value", relay.Encode(r.EditHost(l, text)))
				entries[i].Value, changed = entry.Marshal(), true
			}
		}
	}
	if changed {
		params.Set("additionalContext", entries.Marshal())
	}
	return changed
}

// editTurn applies host edits to a turn/start or turn/steer request of a known thread.
func editTurn(r *relay.Relay, params *relay.Object, l *adapters.ThreadLaunch) bool {
	if l == nil {
		return false
	}
	added := editContext(r, params, l)
	mode := editCollaboration(r, params, l)
	return added || mode
}

// steer applies host edits to a turn/steer request's additional context.
func steer(r *relay.Relay, params *relay.Object) bool {
	id, _ := params.String("threadId")
	t, ok := r.Thread(id)
	if !ok {
		return false
	}
	return editTurn(r, params, t.Launch)
}

func joinText(a, b string) string {
	switch {
	case a == "":
		return b
	case b == "":
		return a
	}
	return a + "\n\n" + b
}
