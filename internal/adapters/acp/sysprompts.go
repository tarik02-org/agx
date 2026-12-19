package acp

import (
	"strings"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/adapters/relay"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// editClientPrompt applies the launch's host edits to the text blocks of the client's system
// prompt.
func editClientPrompt(r *relay.Relay, params *relay.Object, l *adapters.ThreadLaunch) bool {
	if !relay.HasHostEdits(l) {
		return false
	}
	prompt, ok := params.Object("systemPrompt")
	if !ok {
		return false
	}
	content, ok := prompt.Array("content")
	if !ok {
		return false
	}
	// Append, prepend and replace change the first text block; patches every one.
	indices, texts, blocks := []int{}, []string{}, []relay.Object{}
	for i, raw := range content {
		block, ok := relay.Parse(raw)
		if kind, _ := block.String("type"); !ok || kind != "text" {
			continue
		}
		if theirs, ok := block.String("text"); ok {
			indices, texts, blocks = append(indices, i), append(texts, theirs), append(blocks, block)
		}
	}
	changed := false
	for j, text := range r.EditHost(l, texts, 0) {
		if text != texts[j] {
			blocks[j].Set("text", relay.Encode(text))
			content[indices[j]], changed = blocks[j].Marshal(), true
		}
	}
	if changed {
		prompt.Set("content", relay.EncodeArray(content))
		params.Set("systemPrompt", prompt.Marshal())
	}
	return changed
}

// baseEdits plans the launch's base edits for an agent whose default prompt agx cannot read:
// appends join instructions, and a replacement becomes override when the agent takes one in
// override mode and the client asks for no override itself. Prepends and patches need the
// default and do not apply.
func baseEdits(
	r *relay.Relay,
	params *relay.Object,
	l *adapters.ThreadLaunch,
	instructions string,
	overridable bool,
) (string, string) {
	plan, err := sysprompt.PlanBase(l.SystemPrompts, func() (string, error) { return "", sysprompt.ErrNoDefault })
	if err != nil {
		r.WarnOnce(l, "system prompt edits that prepend to or patch the ACP agent's base prompt do not apply: "+
			"agx cannot read it; applying only their appends")
	}
	for _, m := range plan.Misses {
		r.WarnOnce(l, m.String())
	}
	override := ""
	if plan.Replaced {
		prompt, _ := params.Object("systemPrompt")
		mode, _ := prompt.String("mode")
		switch {
		case mode == "override":
			r.WarnOnce(
				l,
				"the client replaces the ACP agent's system prompt itself; base system prompt edits do not apply",
			)
		case !overridable:
			r.WarnOnce(
				l,
				"the ACP agent takes no replacement system prompt; base system prompt replacements do not apply",
			)
		default:
			override = plan.Replace
		}
	}
	if plan.Append != "" {
		instructions = strings.TrimLeft(strings.TrimRight(instructions, "\n")+"\n\n"+plan.Append, "\n")
	}
	return instructions, override
}
