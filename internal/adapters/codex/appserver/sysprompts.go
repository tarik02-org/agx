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

// hostPiece is a piece of text a request adds to the system prompt, and how to put it back.
type hostPiece struct {
	text string
	set  func(text string)
}

// collaborationPiece is the developer instructions of a request's collaboration mode, when it
// sets them as text.
func collaborationPiece(params *relay.Object) (hostPiece, bool) {
	mode, ok := params.Object("collaborationMode")
	if !ok {
		return hostPiece{}, false
	}
	settings, ok := mode.Object("settings")
	if !ok {
		return hostPiece{}, false
	}
	theirs, ok := settings.String("developer_instructions")
	if !ok || theirs == "" {
		return hostPiece{}, false
	}
	return hostPiece{text: theirs, set: func(text string) {
		settings.Set("developer_instructions", relay.Encode(text))
		mode.Set("settings", settings.Marshal())
		params.Set("collaborationMode", mode.Marshal())
	}}, true
}

// contextPieces are the values of the application entries of a turn's additionalContext, which a
// host such as T3 Code adds to the conversation as its own guidance.
func contextPieces(params *relay.Object) []hostPiece {
	raw, ok := params.Get("additionalContext")
	if !ok {
		return nil
	}
	entries, ok := relay.Parse(raw)
	if !ok {
		return nil
	}
	pieces := []hostPiece{}
	for i, field := range entries {
		entry, ok := relay.Parse(field.Value)
		if kind, _ := entry.String("kind"); !ok || kind != "application" {
			continue
		}
		text, ok := entry.String("value")
		if !ok || text == "" {
			continue
		}
		pieces = append(pieces, hostPiece{text: text, set: func(text string) {
			entry.Set("value", relay.Encode(text))
			entries[i].Value = entry.Marshal()
			params.Set("additionalContext", entries.Marshal())
		}})
	}
	return pieces
}

// editPieces applies the launch's host edits to pieces, the first of them primary when primary
// is set, and puts back those that changed.
func editPieces(r *relay.Relay, l *adapters.ThreadLaunch, pieces []hostPiece, primary bool) bool {
	if !relay.HasHostEdits(l) || len(pieces) == 0 {
		return false
	}
	texts := make([]string, len(pieces))
	for i, p := range pieces {
		texts[i] = p.text
	}
	first := -1
	if primary {
		first = 0
	}
	changed := false
	for i, text := range r.EditHost(l, texts, first) {
		if text != pieces[i].text {
			pieces[i].set(text)
			changed = true
		}
	}
	return changed
}

// editHost applies host edits to a new thread's request: append, prepend and replace change its
// developerInstructions, theirs, and patches also its collaboration mode's.
func editHost(r *relay.Relay, params *relay.Object, l *adapters.ThreadLaunch, theirs *string) bool {
	pieces := []hostPiece{{text: *theirs, set: func(text string) { *theirs = text }}}
	if p, ok := collaborationPiece(params); ok {
		pieces = append(pieces, p)
	}
	return editPieces(r, l, pieces, true)
}

// editTurn applies host edits (patches only: the turn has no primary piece) to a turn/start or
// turn/steer request of a known thread.
func editTurn(r *relay.Relay, params *relay.Object, l *adapters.ThreadLaunch) bool {
	if l == nil {
		return false
	}
	pieces := contextPieces(params)
	if p, ok := collaborationPiece(params); ok {
		pieces = append(pieces, p)
	}
	return editPieces(r, l, pieces, false)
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
