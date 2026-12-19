package claude_test

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/adapters/claude"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

func TestRelayInput(t *testing.T) {
	const user = `{"type":"user","message":{"role":"user","content":"a <b> & \"initialize\""}}` + "\n"
	for _, tt := range []struct {
		name, in string
		// append is the expected appendSystemPrompt of the first line, or "-" when the line must
		// pass unchanged.
		append string
	}{
		{
			name: "string append",
			in: `{"type":"control_request","request_id":"r1","request":{"subtype":"initialize","hooks":{},` +
				`"appendSystemPrompt":"T3 <text>","future":[1,2]},"extra":true}` + "\n" + user,
			append: "AGX\n\nT3 <text>",
		},
		{
			name:   "absent append",
			in:     `{"type":"control_request","request_id":"r1","request":{"subtype":"initialize"}}` + "\n" + user,
			append: "-",
		},
		{
			name: "null append",
			in: `{"type":"control_request","request_id":"r1","request":{"subtype":"initialize",` +
				`"appendSystemPrompt":null}}` + "\n" + user,
			append: "-",
		},
		{
			name: "non-string append",
			in: `{"type":"control_request","request_id":"r1","request":{"subtype":"initialize",` +
				`"appendSystemPrompt":["x"]}}` + "\n" + user,
			append: "-",
		},
		{
			name:   "no initialize",
			in:     user + `{"type":"control_request","request":{"subtype":"interrupt"}}` + "\n",
			append: "-",
		},
		{
			name:   "invalid json",
			in:     "{\"initialize\"\n" + user,
			append: "-",
		},
		{
			name:   "no trailing newline",
			in:     `{"type":"control_request","request":{"subtype":"initialize","appendSystemPrompt":""}}`,
			append: "AGX\n\n",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var out bytes.Buffer
			if err := claude.RelayInput(&out, strings.NewReader(tt.in), claude.Initialize{Prompt: "AGX"}); err != nil {
				t.Fatal(err)
			}
			if tt.append == "-" {
				if out.String() != tt.in {
					t.Fatalf("output changed:\n got %q\nwant %q", out.String(), tt.in)
				}
				return
			}
			first, rest, _ := strings.Cut(out.String(), "\n")
			_, wantRest, _ := strings.Cut(tt.in, "\n")
			if rest != wantRest {
				t.Errorf("later lines changed:\n got %q\nwant %q", rest, wantRest)
			}
			var got, want map[string]any
			if err := json.Unmarshal([]byte(first), &got); err != nil {
				t.Fatal(err)
			}
			wantFirst, _, _ := strings.Cut(tt.in, "\n")
			if err := json.Unmarshal([]byte(wantFirst), &want); err != nil {
				t.Fatal(err)
			}
			want["request"].(map[string]any)["appendSystemPrompt"] = tt.append
			if a, b := mustJSON(t, got), mustJSON(t, want); a != b {
				t.Errorf("initialize:\n got %s\nwant %s", a, b)
			}
			if strings.Contains(first, `\u003c`) {
				t.Errorf("initialize escapes HTML: %s", first)
			}
		})
	}
}

func TestRelayInputMergesOnlyFirstInitialize(t *testing.T) {
	init := `{"type":"control_request","request":{"subtype":"initialize","appendSystemPrompt":"x"}}` + "\n"
	big := `{"type":"user","message":"` + strings.Repeat("y", 1<<20) + `"}` + "\n"
	var out bytes.Buffer
	if err := claude.RelayInput(
		&out,
		strings.NewReader(big+init+init+big),
		claude.Initialize{Prompt: "AGX"},
	); err != nil {
		t.Fatal(err)
	}
	lines := strings.SplitAfter(out.String(), "\n")
	if len(lines) != 5 || lines[0] != big || lines[2] != init || lines[3] != big {
		t.Fatalf("lines after the first initialize changed: %d lines", len(lines))
	}
	if !strings.Contains(lines[1], `"AGX\n\nx"`) {
		t.Errorf("first initialize = %s", lines[1])
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestRelayInputEditsSystemPrompts(t *testing.T) {
	host := []sysprompt.Edit{
		{ID: "lean", Target: sysprompt.TargetHost, Mode: sysprompt.ModePatch, Patch: []sysprompt.Op{
			{Op: sysprompt.OpReplace, Match: "Be chatty.", With: "Be brief."},
		}},
	}
	request := func(fields string) string {
		return `{"type":"control_request","request_id":"r1","request":{"subtype":"initialize"` + fields + `}}` + "\n"
	}
	decode := func(t *testing.T, line string) map[string]any {
		t.Helper()
		var message struct {
			Request map[string]any `json:"request"`
		}
		if err := json.Unmarshal([]byte(line), &message); err != nil {
			t.Fatal(err)
		}
		return message.Request
	}

	t.Run("host edits apply to each piece before agx prepends", func(t *testing.T) {
		var out bytes.Buffer
		warnings := []string{}
		in := request(`,"appendSystemPrompt":"Host append. Be chatty.","systemPrompt":"Host prompt. Be chatty."`)
		init := claude.Initialize{Prompt: "AGX", Host: host, Warn: func(m string) { warnings = append(warnings, m) }}
		if err := claude.RelayInput(&out, strings.NewReader(in), init); err != nil {
			t.Fatal(err)
		}
		got := decode(t, out.String())
		if got["appendSystemPrompt"] != "AGX\n\nHost append. Be brief." ||
			got["systemPrompt"] != "Host prompt. Be brief." {
			t.Fatalf("request %v", got)
		}
		if len(warnings) != 0 {
			t.Fatalf("warnings %v", warnings)
		}
	})

	t.Run("a miss warns", func(t *testing.T) {
		var out bytes.Buffer
		warnings := []string{}
		init := claude.Initialize{Host: host, Warn: func(m string) { warnings = append(warnings, m) }}
		if err := claude.RelayInput(
			&out,
			strings.NewReader(request(`,"appendSystemPrompt":"Other."`)),
			init,
		); err != nil {
			t.Fatal(err)
		}
		if got := decode(t, out.String()); got["appendSystemPrompt"] != "Other." || len(warnings) != 1 {
			t.Fatalf("request %v, warnings %v", got, warnings)
		}
	})

	t.Run("the base replacement fills in an absent system prompt", func(t *testing.T) {
		var out bytes.Buffer
		init := claude.Initialize{Base: "Edited base."}
		if err := claude.RelayInput(&out, strings.NewReader(request(``)), init); err != nil {
			t.Fatal(err)
		}
		if got := decode(t, out.String()); got["systemPrompt"] != "Edited base." {
			t.Fatalf("request %v", got)
		}
	})

	t.Run("a host's own system prompt keeps out the base replacement", func(t *testing.T) {
		var out bytes.Buffer
		warnings := []string{}
		init := claude.Initialize{Base: "Edited base.", Warn: func(m string) { warnings = append(warnings, m) }}
		in := request(`,"systemPrompt":"Host prompt."`)
		if err := claude.RelayInput(&out, strings.NewReader(in), init); err != nil {
			t.Fatal(err)
		}
		if out.String() != in || len(warnings) != 1 {
			t.Fatalf("output %q, warnings %v", out.String(), warnings)
		}
	})
}

func TestRelayInputHostEditsChangeOnePiece(t *testing.T) {
	edits := []sysprompt.Edit{
		{ID: "note", Target: sysprompt.TargetHost, Mode: sysprompt.ModeAppend, Text: "Note."},
		{ID: "fix", Target: sysprompt.TargetHost, Mode: sysprompt.ModePatch, Order: 1, Patch: []sysprompt.Op{
			{Op: sysprompt.OpReplace, Match: "chatty", With: "terse", All: true},
			{Op: sysprompt.OpReplace, Match: "only in the prompt", With: "x"},
		}},
	}
	for _, tt := range []struct{ name, in, append, system string }{
		{
			"the append is the primary piece",
			`,"appendSystemPrompt":"Append chatty.","systemPrompt":"Prompt chatty, only in the prompt."`,
			"Append terse.\n\nNote.", "Prompt terse, x.",
		},
		{
			"without an append, the prompt is",
			`,"systemPrompt":"Prompt chatty, only in the prompt."`,
			"", "Prompt terse, x.\n\nNote.",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var out bytes.Buffer
			warnings := []string{}
			in := `{"type":"control_request","request":{"subtype":"initialize"` + tt.in + `}}` + "\n"
			init := claude.Initialize{Host: edits, Warn: func(m string) { warnings = append(warnings, m) }}
			if err := claude.RelayInput(&out, strings.NewReader(in), init); err != nil {
				t.Fatal(err)
			}
			var message struct {
				Request map[string]any `json:"request"`
			}
			if err := json.Unmarshal(out.Bytes(), &message); err != nil {
				t.Fatal(err)
			}
			if got, _ := message.Request["appendSystemPrompt"].(string); got != tt.append {
				t.Errorf("append %q, want %q", got, tt.append)
			}
			if got := message.Request["systemPrompt"]; got != tt.system {
				t.Errorf("prompt %q, want %q", got, tt.system)
			}
			// Each operation matched some piece.
			if len(warnings) != 0 {
				t.Errorf("warnings %q", warnings)
			}
		})
	}
}
