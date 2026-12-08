package mcpskills

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
)

// sessionlessVersion is the protocol revision whose subscriptions/listen replaces the GET stream.
const sessionlessVersion = "2026-07-28"

// indexURI is the extension's index of the skills a server serves.
const indexURI = "skill://index.json"

// ErrNoStream is returned by Listen when the server offers no stream of notifications.
var ErrNoStream = errors.New("the server offers no notification stream")

// Listener follows a server's notifications that may change the skills it serves.
type Listener struct {
	// Opened is called once the stream is open.
	Opened func()
	// Changed is called for each notification that may change the server's skills. The extension
	// defines none of its own: a server announces changed skills as changed resources.
	Changed func()
	// AllowWithoutSkills follows list change notifications even when the server does not declare
	// the MCP Skills extension, for servers watched for their instructions.
	AllowWithoutSkills bool
}

// Listen opens a stream of the server's notifications at endpoint and follows it until it ends:
// a subscriptions/listen stream when the server speaks the sessionless 2026-07-28 revision, the
// GET stream of an initialized session otherwise. It returns nil when the server ends the stream,
// ErrNotServed when an initialized server does not declare the extension, and ErrNoStream when it
// keeps no stream.
func (l Listener) Listen(ctx context.Context, client *http.Client, endpoint string) error {
	resp, err := l.subscribe(ctx, client, endpoint)
	if err != nil || resp == nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	l.Opened()
	return readEvents(resp.Body, l.follow)
}

// subscribe opens a subscriptions/listen stream. A server that does not speak the revision
// rejects the request, and the stream of an initialized session is followed instead; resp is nil
// when that stream has ended.
func (l Listener) subscribe(ctx context.Context, client *http.Client, endpoint string) (*http.Response, error) {
	body, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      "skills",
		"method":  "subscriptions/listen",
		"params": map[string]any{
			"_meta": map[string]any{
				"io.modelcontextprotocol/protocolVersion": sessionlessVersion,
				"io.modelcontextprotocol/clientInfo":      map[string]string{"name": "agx", "version": "1"},
				"io.modelcontextprotocol/clientCapabilities": map[string]any{
					"extensions": map[string]any{Extension: map[string]any{}},
				},
			},
			"notifications": map[string]any{
				"resourcesListChanged":  true,
				"resourceSubscriptions": []string{indexURI},
			},
		},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Mcp-Protocol-Version", sessionlessVersion)
	req.Header.Set("Mcp-Method", "subscriptions/listen")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		_ = resp.Body.Close()
		return nil, HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(b))}
	case resp.StatusCode < 300 && mediaType == "text/event-stream":
		return resp, nil
	}
	// Anything else, such as 400 for an unknown version or a JSON-RPC error, is a server of an
	// earlier revision.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()
	return nil, l.session(ctx, client, endpoint)
}

// session follows the GET stream of an initialized session.
func (l Listener) session(ctx context.Context, client *http.Client, endpoint string) error {
	s := &session{client: client, endpoint: endpoint}
	var initialized struct {
		Capabilities struct {
			Resources struct {
				Subscribe bool `json:"subscribe"`
			} `json:"resources"`
			Extensions map[string]json.RawMessage `json:"extensions"`
		} `json:"capabilities"`
	}
	if err := s.call(ctx, "initialize", map[string]any{
		"protocolVersion": protocolVersion,
		"capabilities":    map[string]any{"extensions": map[string]any{Extension: map[string]any{}}},
		"clientInfo":      map[string]string{"name": "agx", "version": "1"},
	}, &initialized); err != nil {
		return err
	}
	defer s.close()
	if err := s.notify(ctx, "notifications/initialized"); err != nil {
		return err
	}
	if _, ok := initialized.Capabilities.Extensions[Extension]; !ok && !l.AllowWithoutSkills {
		return ErrNotServed
	}
	if initialized.Capabilities.Resources.Subscribe {
		// A server without an index answers with an error, which leaves list changes to follow.
		var ignored json.RawMessage
		_ = s.call(ctx, "resources/subscribe", map[string]string{"uri": indexURI}, &ignored)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Mcp-Session-Id", s.id)
	req.Header.Set("Mcp-Protocol-Version", protocolVersion)
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode == http.StatusMethodNotAllowed:
		return ErrNoStream
	case resp.StatusCode >= 300:
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(b))}
	}
	l.Opened()
	return readEvents(resp.Body, l.follow)
}

// follow calls Changed for a notification that may change the server's skills, and ends the
// stream at the response that closes a subscriptions/listen stream.
func (l Listener) follow(data []byte) bool {
	var message struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			URI string `json:"uri"`
		} `json:"params"`
	}
	if json.Unmarshal(data, &message) != nil {
		return false
	}
	switch {
	case message.Method == "" && message.ID != nil:
		return true
	case message.Method == "notifications/resources/list_changed",
		message.Method == "notifications/resources/updated" && strings.HasPrefix(message.Params.URI, "skill://"):
		l.Changed()
	}
	return false
}
