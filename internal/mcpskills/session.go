package mcpskills

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

// open initializes a session at endpoint with header added to each request.
func open(ctx context.Context, client *http.Client, endpoint string, header http.Header) (*session, error) {
	s := &session{client: client, endpoint: endpoint, header: header}
	var result json.RawMessage
	if err := s.call(ctx, "initialize", map[string]any{
		"protocolVersion": protocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]string{"name": "agx", "version": "1"},
	}, &result); err != nil {
		return nil, fmt.Errorf("initialize: %w", err)
	}
	if err := s.notify(ctx, "notifications/initialized"); err != nil {
		s.close()
		return nil, err
	}
	return s, nil
}

// ReadResource opens a session at endpoint with header added to each request, reads the
// resource uri, and ends the session.
func ReadResource(
	ctx context.Context,
	client *http.Client,
	endpoint string,
	header http.Header,
	uri string,
) ([]byte, error) {
	s, err := open(ctx, client, endpoint, header)
	if err != nil {
		return nil, err
	}
	defer s.close()
	content, err := s.read(ctx, uri)
	if err != nil {
		return nil, fmt.Errorf("resources/read %s: %w", uri, err)
	}
	return content, nil
}

// CallTool opens a session at endpoint with header added to each request, calls tool name with
// arguments, and ends the session. A result the tool marks as an error fails with its text.
func CallTool(
	ctx context.Context,
	client *http.Client,
	endpoint string,
	header http.Header,
	name string,
	arguments any,
) error {
	s, err := open(ctx, client, endpoint, header)
	if err != nil {
		return err
	}
	defer s.close()
	var result struct {
		IsError bool `json:"isError"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := s.call(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments}, &result); err != nil {
		return fmt.Errorf("tools/call %s: %w", name, err)
	}
	if result.IsError {
		message := "the tool failed"
		if len(result.Content) > 0 && result.Content[0].Text != "" {
			message = result.Content[0].Text
		}
		return fmt.Errorf("tools/call %s: %w", name, errors.New(message))
	}
	return nil
}
