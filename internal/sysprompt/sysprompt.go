// Package sysprompt edits system prompts: the harness's own default prompt (the base) and the
// text a host such as an Agent SDK application adds to it. Edits append, prepend, replace or
// patch; packages/system-prompt implements the same rules for agx hub and the OpenCode plugin,
// and both pass the cases in packages/system-prompt/test/cases.json.
package sysprompt

import (
	"errors"
	"fmt"
	"slices"
	"strings"
)

// Target is the text an edit changes.
type Target string

const (
	// TargetBase is the harness's own default system prompt.
	TargetBase Target = "base"
	// TargetHost is the system prompt text a host application adds, such as an Agent SDK
	// application's append or Codex app-server developer instructions.
	TargetHost Target = "host"
)

// Mode is how an edit changes its target.
type Mode string

const (
	ModeAppend  Mode = "append"
	ModePrepend Mode = "prepend"
	ModeReplace Mode = "replace"
	ModePatch   Mode = "patch"
)

// OnMiss is what a patch does when an operation finds nothing to change.
type OnMiss string

const (
	// OnMissWarn skips the operation, applies the others, and reports the miss.
	OnMissWarn OnMiss = "warn"
	// OnMissSkip leaves the edit out entirely and reports the miss.
	OnMissSkip OnMiss = "skip"
)

// OpKind names a patch operation.
type OpKind string

const (
	// OpRemoveSection removes a Markdown section: the line equal to Heading, through the line
	// before the next heading of the same or a higher level outside code fences.
	OpRemoveSection OpKind = "remove_section"
	// OpReplace replaces the first occurrence of Match, or every one with All, by With.
	OpReplace OpKind = "replace"
	// OpInsertBefore and OpInsertAfter insert Text exactly before or after the first
	// occurrence of Anchor, adding no separator.
	OpInsertBefore OpKind = "insert_before"
	OpInsertAfter  OpKind = "insert_after"
)

// Op is one patch operation. Matching is literal and case-sensitive.
type Op struct {
	Op      OpKind `yaml:"op"                json:"op"`
	Heading string `yaml:"heading,omitempty" json:"heading,omitempty"`
	Match   string `yaml:"match,omitempty"   json:"match,omitempty"`
	With    string `yaml:"with,omitempty"    json:"with,omitempty"`
	All     bool   `yaml:"all,omitempty"     json:"all,omitempty"`
	Anchor  string `yaml:"anchor,omitempty"  json:"anchor,omitempty"`
	Text    string `yaml:"text,omitempty"    json:"text,omitempty"`
}

// Validate reports an operation missing the fields its kind needs.
func (o Op) Validate() error {
	switch o.Op {
	case OpRemoveSection:
		if level(trim(o.Heading)) == 0 {
			return fmt.Errorf("remove_section: heading %q is not a Markdown heading", o.Heading)
		}
	case OpReplace:
		if o.Match == "" {
			return fmt.Errorf("replace: match is empty")
		}
	case OpInsertBefore, OpInsertAfter:
		if o.Anchor == "" {
			return fmt.Errorf("%s: anchor is empty", o.Op)
		}
	default:
		return fmt.Errorf("unknown operation %q", o.Op)
	}
	return nil
}

// Edit is one system prompt edit, its text already read.
type Edit struct {
	ID     string `json:"id"`
	Target Target `json:"target"`
	Mode   Mode   `json:"mode"`
	// Text is what append, prepend and replace use.
	Text  string `json:"text,omitempty"`
	Patch []Op   `json:"patch,omitempty"`
	// Order sorts edits of one target, lower first, then by ID.
	Order  int    `json:"order,omitempty"`
	OnMiss OnMiss `json:"on_miss,omitempty"`
}

// Miss is a patch operation that found nothing to change.
type Miss struct {
	Edit string `json:"edit"`
	// Op is the operation's index in the edit's patch.
	Op int `json:"op"`
	// Skipped is true when the edit was left out because of it.
	Skipped bool   `json:"skipped,omitempty"`
	Reason  string `json:"reason"`
}

func (m Miss) String() string {
	if m.Skipped {
		return fmt.Sprintf("system prompt %s left out: operation %d %s", m.Edit, m.Op+1, m.Reason)
	}
	return fmt.Sprintf("system prompt %s: operation %d %s", m.Edit, m.Op+1, m.Reason)
}

// For returns the edits of target in the order they apply.
func For(edits []Edit, target Target) []Edit {
	out := []Edit{}
	for _, e := range edits {
		if e.Target == target {
			out = append(out, e)
		}
	}
	slices.SortStableFunc(out, func(a, b Edit) int {
		if a.Order != b.Order {
			return a.Order - b.Order
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out
}

// Apply applies edits to text in order. Append and prepend join with a blank line, unless
// text is empty.
func Apply(text string, edits []Edit) (string, []Miss) {
	misses := []Miss{}
	for _, e := range edits {
		switch e.Mode {
		case ModeAppend:
			text = join(text, e.Text)
		case ModePrepend:
			text = join(e.Text, text)
		case ModeReplace:
			text = e.Text
		case ModePatch:
			patched, missed := patch(text, e)
			misses = append(misses, missed...)
			if e.OnMiss == OnMissSkip && len(missed) > 0 {
				continue
			}
			text = patched
		}
	}
	return text, misses
}

// join puts one blank line between a and b, whatever line breaks they end or start with.
func join(a, b string) string {
	switch {
	case a == "":
		return b
	case b == "":
		return a
	}
	return strings.TrimRight(a, "\r\n") + "\n\n" + strings.TrimLeft(b, "\r\n")
}

// trim strips the ASCII blanks around a line, as packages/system-prompt does: Unicode's
// notion of space differs between Go and JavaScript.
func trim(line string) string { return strings.Trim(line, " \t\r\n") }

func patch(text string, e Edit) (string, []Miss) {
	misses := []Miss{}
	for i, o := range e.Patch {
		next, ok := apply(text, o)
		if !ok {
			misses = append(misses, Miss{Edit: e.ID, Op: i, Skipped: e.OnMiss == OnMissSkip, Reason: reason(o)})
			continue
		}
		text = next
	}
	return text, misses
}

func reason(o Op) string {
	switch o.Op {
	case OpRemoveSection:
		return fmt.Sprintf("found no heading \"%s\"", trim(o.Heading))
	case OpReplace:
		return fmt.Sprintf("found no \"%s\"", o.Match)
	default:
		return fmt.Sprintf("found no anchor \"%s\"", o.Anchor)
	}
}

func apply(text string, o Op) (string, bool) {
	switch o.Op {
	case OpRemoveSection:
		return removeSection(text, trim(o.Heading))
	case OpReplace:
		if !strings.Contains(text, o.Match) {
			return text, false
		}
		if o.All {
			return strings.ReplaceAll(text, o.Match, o.With), true
		}
		return strings.Replace(text, o.Match, o.With, 1), true
	case OpInsertBefore, OpInsertAfter:
		i := strings.Index(text, o.Anchor)
		if i < 0 {
			return text, false
		}
		if o.Op == OpInsertAfter {
			i += len(o.Anchor)
		}
		return text[:i] + o.Text + text[i:], true
	}
	return text, false
}

// ErrNoDefault is what a default prompt source answers when the harness has none to read.
var ErrNoDefault = errors.New("the harness's default system prompt is not known")

// Plan is how a launch applies its base edits through the harness's own mechanisms.
type Plan struct {
	// Append is text for the harness's native append; set only when every edit appends, so
	// the harness keeps building its default prompt, dynamic sections included.
	Append string
	// Replace is the whole system prompt, used when Replaced.
	Replace  string
	Replaced bool
	Misses   []Miss
}

// PlanBase plans the base edits among edits. Edits that only append need no default prompt;
// after a replace, only the edits from the last replace on count. Anything else reads the
// default from def; when that fails, the plan keeps the appends alone and returns the error.
func PlanBase(edits []Edit, def func() (string, error)) (Plan, error) {
	base := For(edits, TargetBase)
	if len(base) == 0 {
		return Plan{}, nil
	}
	appends := ""
	onlyAppends := true
	last := -1
	for i, e := range base {
		if e.Mode == ModeAppend {
			appends = join(appends, e.Text)
		} else {
			onlyAppends = false
		}
		if e.Mode == ModeReplace {
			last = i
		}
	}
	if onlyAppends {
		return Plan{Append: appends}, nil
	}
	if last >= 0 {
		text, misses := Apply("", base[last:])
		return Plan{Replace: text, Replaced: true, Misses: misses}, nil
	}
	text, err := def()
	if err != nil {
		return Plan{Append: appends}, err
	}
	text, misses := Apply(text, base)
	return Plan{Replace: text, Replaced: true, Misses: misses}, nil
}

// removeSection removes the section headed by the line equal to heading: through the line
// before the next heading of its level or higher, its trailing blank lines included.
func removeSection(text, heading string) (string, bool) {
	want := level(heading)
	lines := strings.SplitAfter(text, "\n")
	start, end := -1, len(lines)
	fence := ""
	for i, line := range lines {
		trimmed := trim(line)
		if f := fenceOf(trimmed); f != "" {
			switch {
			case fence == "":
				fence = f
			case strings.HasPrefix(trimmed, fence) && strings.TrimLeft(trimmed, fence[:1]) == "":
				fence = ""
			}
			continue
		}
		if fence != "" {
			continue
		}
		if start < 0 {
			if trimmed == heading {
				start = i
			}
			continue
		}
		if l := level(trimmed); l > 0 && l <= want {
			end = i
			break
		}
	}
	if start < 0 {
		return text, false
	}
	return strings.Join(lines[:start], "") + strings.Join(lines[end:], ""), true
}

// level is the level of a Markdown ATX heading line, 0 for any other line.
func level(line string) int {
	n := 0
	for n < len(line) && line[n] == '#' {
		n++
	}
	if n == 0 || n > 6 || n < len(line) && line[n] != ' ' && line[n] != '\t' {
		return 0
	}
	return n
}

// fenceOf is the fence a code fence line opens or closes with, empty for any other line.
func fenceOf(line string) string {
	for _, c := range []byte{'`', '~'} {
		n := 0
		for n < len(line) && line[n] == c {
			n++
		}
		if n >= 3 {
			return line[:n]
		}
	}
	return ""
}
