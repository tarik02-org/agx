// Package mcpskills fetches the skills MCP servers serve over the MCP Skills extension, keeps
// them in the cache as skill directories, and decides which of them a launch gets.
package mcpskills

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sync/errgroup"
)

// Extension is the capability key of the MCP Skills extension (SEP-2640).
const Extension = "io.modelcontextprotocol/skills"

const (
	protocolVersion = "2025-11-25"
	// maxFiles and maxBytes are the extension's limits on one skill.
	maxFiles = 512
	maxBytes = 16 << 20
	// maxPages stops a server whose cursors never end.
	maxPages = 100
	// parallelReads is how many skills are read at once.
	parallelReads = 8
)

var (
	skillName = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	digest    = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

// ErrNotServed is returned by Fetch when the server does not declare the extension.
var ErrNotServed = errors.New("the server does not serve skills (no " + Extension + " extension)")

// File is one file of a skill, by its slash-separated path inside the skill's directory.
type File struct {
	Path    string `json:"path"`
	Content []byte `json:"content"`
}

// Skill is a skill a server serves, with every file it lists.
type Skill struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	// URI is the resource URI of the skill's SKILL.md.
	URI   string `json:"uri"`
	Files []File `json:"files"`
}

// HTTPError is a refused request, such as 401 from a server that needs a login.
type HTTPError struct {
	Status int
	Body   string
}

func (e HTTPError) Error() string {
	if e.Body == "" {
		return fmt.Sprintf("HTTP %d", e.Status)
	}
	return fmt.Sprintf("HTTP %d: %s", e.Status, e.Body)
}

// RPCError is a JSON-RPC error the server answered with.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *RPCError) Error() string { return fmt.Sprintf("%s (%d)", e.Message, e.Code) }

// session is a streamable HTTP MCP session, enough for requests and their single responses.
type session struct {
	client   *http.Client
	endpoint string
	// header is added to every request.
	header http.Header
	id     string
	next   atomic.Int64
}

// Fetch opens an MCP session at endpoint and reads every skill the server lists with each of its
// files. A skill whose files are generated ("dynamic") gets its SKILL.md alone. A skill that
// breaks the extension's rules fails the fetch, so a launch never gets part of a skill.
func Fetch(ctx context.Context, client *http.Client, endpoint string) ([]Skill, error) {
	s := &session{client: client, endpoint: endpoint}
	var initialized struct {
		Capabilities struct {
			Extensions map[string]json.RawMessage `json:"extensions"`
		} `json:"capabilities"`
	}
	if err := s.call(ctx, "initialize", map[string]any{
		"protocolVersion": protocolVersion,
		"capabilities":    map[string]any{"extensions": map[string]any{Extension: map[string]any{}}},
		"clientInfo":      map[string]string{"name": "agx", "version": "1"},
	}, &initialized); err != nil {
		return nil, fmt.Errorf("initialize: %w", err)
	}
	defer s.close()
	if err := s.notify(ctx, "notifications/initialized"); err != nil {
		return nil, err
	}
	if _, ok := initialized.Capabilities.Extensions[Extension]; !ok {
		return nil, ErrNotServed
	}
	type listed struct {
		URI         string `json:"uri"`
		Frontmatter struct {
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"frontmatter"`
		Resources json.RawMessage `json:"resources"`
	}
	entries := []listed{}
	cursor := ""
	for page := 0; ; page++ {
		if page == maxPages {
			return nil, errors.New("skills/list: too many pages")
		}
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		var result struct {
			Skills     []listed `json:"skills"`
			NextCursor string   `json:"nextCursor"`
		}
		if err := s.call(ctx, "skills/list", params, &result); err != nil {
			return nil, fmt.Errorf("skills/list: %w", err)
		}
		entries = append(entries, result.Skills...)
		if result.NextCursor == "" || result.NextCursor == cursor {
			break
		}
		cursor = result.NextCursor
	}
	skills := make([]Skill, len(entries))
	g, gctx := errgroup.WithContext(ctx)
	g.SetLimit(parallelReads)
	for i, entry := range entries {
		g.Go(func() error {
			skill, err := s.skill(
				gctx,
				entry.URI,
				entry.Frontmatter.Name,
				entry.Frontmatter.Description,
				entry.Resources,
			)
			if err != nil {
				return fmt.Errorf("skill %s: %w", entry.URI, err)
			}
			skills[i] = skill
			return nil
		})
	}
	return skills, g.Wait()
}

// Initialize opens an MCP session at endpoint with header added to each request, and returns
// the server's initialize result once the session is ended again.
func Initialize(
	ctx context.Context,
	client *http.Client,
	endpoint string,
	header http.Header,
) (json.RawMessage, error) {
	s := &session{client: client, endpoint: endpoint, header: header}
	var result json.RawMessage
	if err := s.call(ctx, "initialize", map[string]any{
		"protocolVersion": protocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]string{"name": "agx", "version": "1"},
	}, &result); err != nil {
		return nil, fmt.Errorf("initialize: %w", err)
	}
	defer s.close()
	if err := s.notify(ctx, "notifications/initialized"); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *session) skill(ctx context.Context, uri, name, description string, resources json.RawMessage) (Skill, error) {
	skill := Skill{Name: name, Description: description, URI: uri}
	dir, ok := strings.CutSuffix(uri, "/SKILL.md")
	if !ok || !strings.HasPrefix(dir, "skill://") {
		return skill, errors.New("the skill's URI does not name a skill://…/SKILL.md")
	}
	if !skillName.MatchString(name) || len(name) > 64 || path.Base(dir) != name {
		return skill, fmt.Errorf(
			"name %q must be the last segment of its URI, in lowercase letters, digits and hyphens",
			name,
		)
	}
	if strings.TrimSpace(description) == "" {
		return skill, errors.New("the skill has no description")
	}
	type resource struct {
		URI    string `json:"uri"`
		Digest string `json:"digest"`
		Size   int64  `json:"size"`
	}
	var listed []resource
	var dynamic string
	if json.Unmarshal(resources, &dynamic) == nil && dynamic == "dynamic" {
		listed = []resource{{URI: uri}}
	} else if err := json.Unmarshal(resources, &listed); err != nil {
		return skill, fmt.Errorf("resources: %w", err)
	}
	if len(listed) > maxFiles {
		return skill, fmt.Errorf("%d files; at most %d", len(listed), maxFiles)
	}
	total := 0
	for _, r := range listed {
		rel, ok := strings.CutPrefix(r.URI, dir+"/")
		if !ok || rel != path.Clean(rel) || strings.HasPrefix(rel, "../") || strings.Contains(rel, "\\") ||
			path.IsAbs(rel) {
			return skill, fmt.Errorf("file %s lies outside the skill", r.URI)
		}
		content, err := s.read(ctx, r.URI)
		if err != nil {
			return skill, fmt.Errorf("reading %s: %w", r.URI, err)
		}
		if r.Digest != "" {
			sum := sha256.Sum256(content)
			if !digest.MatchString(r.Digest) || r.Digest != "sha256:"+hex.EncodeToString(sum[:]) ||
				int64(len(content)) != r.Size {
				return skill, fmt.Errorf("file %s does not match its listed digest and size", r.URI)
			}
		}
		total += len(content)
		if total > maxBytes {
			return skill, fmt.Errorf("files larger than %d bytes", maxBytes)
		}
		skill.Files = append(skill.Files, File{Path: rel, Content: content})
	}
	if !hasFile(skill.Files, "SKILL.md") {
		return skill, errors.New("the skill lists no SKILL.md")
	}
	return skill, nil
}

func hasFile(files []File, rel string) bool {
	for _, f := range files {
		if f.Path == rel {
			return true
		}
	}
	return false
}

func (s *session) read(ctx context.Context, uri string) ([]byte, error) {
	var result struct {
		Contents []struct {
			URI  string  `json:"uri"`
			Text *string `json:"text"`
			Blob *string `json:"blob"`
		} `json:"contents"`
	}
	if err := s.call(ctx, "resources/read", map[string]string{"uri": uri}, &result); err != nil {
		return nil, err
	}
	for _, c := range result.Contents {
		if c.URI != uri {
			continue
		}
		switch {
		case c.Text != nil:
			return []byte(*c.Text), nil
		case c.Blob != nil:
			return base64.StdEncoding.DecodeString(*c.Blob)
		}
	}
	return nil, errors.New("the server returned no content for it")
}

func (s *session) post(ctx context.Context, message any) (*http.Response, error) {
	body, err := json.Marshal(message)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	for name, values := range s.header {
		req.Header[name] = values
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if s.id != "" {
		req.Header.Set("Mcp-Session-Id", s.id)
		req.Header.Set("Mcp-Protocol-Version", protocolVersion)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		_ = resp.Body.Close()
		return nil, HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(b))}
	}
	return resp, nil
}

func (s *session) notify(ctx context.Context, method string) error {
	resp, err := s.post(ctx, map[string]any{"jsonrpc": "2.0", "method": method})
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.Body.Close()
}

// call sends a request and decodes its result into out. The response comes as JSON or as an
// event stream, which may carry notifications and requests before it.
func (s *session) call(ctx context.Context, method string, params, out any) error {
	id := s.next.Add(1)
	resp, err := s.post(ctx, map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if s.id == "" {
		s.id = resp.Header.Get("Mcp-Session-Id")
	}
	type response struct {
		ID     json.RawMessage `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *RPCError       `json:"error"`
	}
	// answer finds the response to this request in a message, which may be another one.
	answer := func(data []byte) *response {
		var r response
		if json.Unmarshal(data, &r) != nil || string(r.ID) != fmt.Sprint(id) {
			return nil
		}
		return &r
	}
	finish := func(r *response) error {
		if r.Error != nil {
			return r.Error
		}
		return json.Unmarshal(r.Result, out)
	}
	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if mediaType != "text/event-stream" {
		b, err := io.ReadAll(io.LimitReader(resp.Body, 4*maxBytes))
		if err != nil {
			return err
		}
		if r := answer(b); r != nil {
			return finish(r)
		}
		return fmt.Errorf("no response to %s", method)
	}
	var result *response
	err = readEvents(resp.Body, func(data []byte) bool {
		result = answer(data)
		return result != nil
	})
	switch {
	case result != nil:
		return finish(result)
	case err == nil:
		return fmt.Errorf("no response to %s", method)
	}
	return err
}

// readEvents passes the data of each event of an event stream to each until it returns true. It
// returns nil then or when the stream ends, and the error that broke the stream otherwise.
func readEvents(body io.Reader, each func(data []byte) bool) error {
	reader := bufio.NewReaderSize(body, 64<<10)
	var data bytes.Buffer
	for {
		line, err := reader.ReadBytes('\n')
		line = bytes.TrimRight(line, "\r\n")
		switch {
		case bytes.HasPrefix(line, []byte("data:")):
			data.Write(bytes.TrimPrefix(bytes.TrimPrefix(line, []byte("data:")), []byte(" ")))
			data.WriteByte('\n')
		case len(line) == 0 && data.Len() > 0:
			if each(data.Bytes()) {
				return nil
			}
			data.Reset()
		}
		if err != nil {
			if data.Len() > 0 && each(data.Bytes()) || errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

// close ends the session; a server that keeps none answers 405, which is fine.
func (s *session) close() {
	if s.id == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, s.endpoint, nil)
	if err != nil {
		return
	}
	req.Header.Set("Mcp-Session-Id", s.id)
	if resp, err := s.client.Do(req); err == nil {
		_ = resp.Body.Close()
	}
}
