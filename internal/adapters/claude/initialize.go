package claude

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"

	"github.com/tarik02-org/agx/internal/sysprompt"
)

// Initialize is how the wrapper edits the first stream-json initialize request an Agent SDK
// host sends.
type Initialize struct {
	// Prompt is prepended to a string appendSystemPrompt: agx's instructions and base appends.
	Prompt string
	// Host edits the string appendSystemPrompt and systemPrompt, each on its own, before Prompt
	// is prepended.
	Host []sysprompt.Edit
	// Base becomes the systemPrompt of a request that sends none: the base prompt the launch's
	// edits made, empty when they replace nothing.
	Base string
	// Warn reports a miss, or base edits that a host's own system prompt overrides.
	Warn func(message string)
}

func (i Initialize) empty() bool { return i.Prompt == "" && len(i.Host) == 0 && i.Base == "" }

func (i Initialize) warn(message string) {
	if i.Warn != nil {
		i.Warn(message)
	}
}

// RelayInput copies stream-json messages from src to dst. In the first initialize control
// request it edits a string appendSystemPrompt and systemPrompt as init says: Claude Code uses
// the append in place of --append-system-prompt-file, and a request without one keeps the
// file's content. Every other line is forwarded byte for byte, and the request keeps the fields
// agx does not know.
func RelayInput(dst io.Writer, src io.Reader, init Initialize) error {
	r := bufio.NewReaderSize(src, 64<<10)
	for {
		line, err := r.ReadBytes('\n')
		if len(line) > 0 {
			merged, initialize := mergeInitialize(line, init)
			if _, err := dst.Write(merged); err != nil {
				return err
			}
			if initialize {
				break
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
	_, err := io.Copy(dst, r)
	return err
}

// mergeInitialize returns line edited as init says when it is an initialize control request,
// and whether it is one.
func mergeInitialize(line []byte, init Initialize) ([]byte, bool) {
	if !bytes.Contains(line, []byte(`"initialize"`)) {
		return line, false
	}
	var message map[string]json.RawMessage
	if json.Unmarshal(line, &message) != nil {
		return line, false
	}
	var kind string
	if json.Unmarshal(message["type"], &kind) != nil || kind != "control_request" {
		return line, false
	}
	var request map[string]json.RawMessage
	if json.Unmarshal(message["request"], &request) != nil {
		return line, false
	}
	var subtype string
	if json.Unmarshal(request["subtype"], &subtype) != nil || subtype != "initialize" {
		return line, false
	}
	if init.empty() {
		return line, true
	}
	changed := false
	set := func(key, value string) {
		if encoded, err := encode(value); err == nil {
			request[key], changed = encoded, true
		}
	}
	appended, hasAppend := text(request["appendSystemPrompt"])
	theirAppend := appended
	raw, present := request["systemPrompt"]
	system, hasSystem := text(raw)
	if len(init.Host) > 0 && (hasAppend || hasSystem) {
		// Append, prepend and replace change the append when there is one, else the prompt.
		pieces := []string{appended, system}
		primary := 0
		if !hasAppend {
			primary = 1
		}
		edited, misses := sysprompt.ApplyPieces(pieces, primary, init.Host)
		for _, m := range misses {
			init.warn(m.String())
		}
		if hasAppend {
			appended = edited[0]
		}
		if hasSystem && edited[1] != system {
			set("systemPrompt", edited[1])
		}
	}
	// Absent or not a string, the harness keeps the flag-given append, or rejects the request.
	if hasAppend {
		if init.Prompt != "" {
			appended = init.Prompt + "\n\n" + appended
		}
		if appended != theirAppend {
			set("appendSystemPrompt", appended)
		}
	}
	switch {
	case hasSystem && init.Base != "":
		init.warn("the host sets Claude Code's system prompt itself; base system prompt edits do not apply")
	case !hasSystem && (!present || isNull(raw)) && init.Base != "":
		set("systemPrompt", init.Base)
	}
	if !changed {
		return line, true
	}
	var err error
	if message["request"], err = encode(request); err != nil {
		return line, true
	}
	out, err := encode(message)
	if err != nil {
		return line, true
	}
	return append(out, '\n'), true
}

// text decodes a JSON string; ok is false for anything else.
func text(raw json.RawMessage) (string, bool) {
	raw = bytes.TrimSpace(raw)
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

func isNull(raw json.RawMessage) bool { return bytes.Equal(bytes.TrimSpace(raw), []byte("null")) }

// encode marshals without HTML escaping, so unchanged fields keep their characters.
func encode(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}
