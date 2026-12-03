package mcpruntime

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strconv"
)

// KeepInstructionsHeader on a request asks an endpoint that strips the server's instructions to
// leave them in, for agx's own fetch of them. The upstream never sees it.
const KeepInstructionsHeader = "X-Agx-Keep-Instructions"

// FullInstructionsHeader is sent as FullInstructionsValue to HTTP upstreams whose instructions
// agx delivers natively, so servers that cap MCP initialize instructions (such as agx hub) return
// every section in full and omit any synthetic overflow skill.
const (
	FullInstructionsHeader = "X-Agx-Instructions"
	FullInstructionsValue  = "full"
)

// SetInstructionsDelivered says whether the launch gets the server's instructions from agx, so
// that the endpoint leaves them out of the initialize and server/discover results the harness
// receives, which would deliver them twice.
func (e *Endpoint) SetInstructionsDelivered(delivered bool) { e.instructionsDelivered.Store(delivered) }

// InstructionsDelivered reports what SetInstructionsDelivered set last.
func (e *Endpoint) InstructionsDelivered() bool { return e.instructionsDelivered.Load() }

// stripsInstructions reports whether the response to a request of method leaves out the
// server's instructions.
func (e *Endpoint) stripsInstructions(r *http.Request, method string) bool {
	return (method == "initialize" || method == "server/discover") &&
		e.instructionsDelivered.Load() &&
		r.Header.Get(KeepInstructionsHeader) == ""
}

// stripInstructions removes instructions from the result of each JSON-RPC response resp carries,
// as JSON or as an event stream, which it rewrites event by event as it arrives.
func stripInstructions(resp *http.Response) error {
	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	switch mediaType {
	case "application/json":
		data, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			return err
		}
		data = withoutInstructions(data)
		resp.Body = io.NopCloser(bytes.NewReader(data))
		resp.ContentLength = int64(len(data))
		resp.Header.Set("Content-Length", strconv.Itoa(len(data)))
	case "text/event-stream":
		body := resp.Body
		reader, writer := io.Pipe()
		go func() { _ = writer.CloseWithError(rewriteEvents(body, writer)) }()
		resp.Body = struct {
			io.Reader
			io.Closer
		}{reader, closers{reader, body}}
		resp.ContentLength = -1
		resp.Header.Del("Content-Length")
	}
	return nil
}

type closers []io.Closer

func (c closers) Close() error {
	for _, closer := range c {
		_ = closer.Close()
	}
	return nil
}

// rewriteEvents copies an event stream from body to w, with instructions removed from the data
// of each event, and returns the error that ended body.
func rewriteEvents(body io.ReadCloser, w io.Writer) error {
	defer func() { _ = body.Close() }()
	reader := bufio.NewReaderSize(body, 64<<10)
	var event, data bytes.Buffer
	hasData := false
	flush := func() error {
		if hasData {
			event.WriteString("data: ")
			event.Write(withoutInstructions(bytes.TrimSuffix(data.Bytes(), []byte("\n"))))
			event.WriteString("\n")
		}
		event.WriteString("\n")
		_, err := w.Write(event.Bytes())
		event.Reset()
		data.Reset()
		hasData = false
		return err
	}
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimRight(line, "\r\n")
			switch {
			case len(trimmed) == 0:
				if werr := flush(); werr != nil {
					return werr
				}
			case bytes.HasPrefix(trimmed, []byte("data:")):
				value := bytes.TrimPrefix(trimmed, []byte("data:"))
				data.Write(bytes.TrimPrefix(value, []byte(" ")))
				data.WriteByte('\n')
				hasData = true
			default:
				event.Write(trimmed)
				event.WriteByte('\n')
			}
		}
		if err != nil {
			if event.Len() > 0 || hasData {
				if werr := flush(); werr != nil {
					return werr
				}
			}
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

// withoutInstructions returns a JSON-RPC message with instructions removed from its result, or
// the message as it is when it is no response with them.
func withoutInstructions(message []byte) []byte {
	var fields map[string]json.RawMessage
	if json.Unmarshal(message, &fields) != nil {
		return message
	}
	var result map[string]json.RawMessage
	if json.Unmarshal(fields["result"], &result) != nil {
		return message
	}
	if _, ok := result["instructions"]; !ok {
		return message
	}
	delete(result, "instructions")
	var err error
	if fields["result"], err = json.Marshal(result); err != nil {
		return message
	}
	out, err := json.Marshal(fields)
	if err != nil {
		return message
	}
	return out
}
