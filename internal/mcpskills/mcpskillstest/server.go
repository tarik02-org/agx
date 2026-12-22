// Package mcpskillstest serves skills over the MCP Skills extension, for tests.
package mcpskillstest

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

// Skill is a skill the server serves: its directory under skill:// and its files.
type Skill struct {
	Dir         string
	Name        string
	Description string
	Files       map[string]string
	// Dynamic lists the skill's resources as "dynamic", without digests.
	Dynamic bool
	// Corrupt serves SKILL.md with a digest that does not match it.
	Corrupt bool
}

// Server is a streamable HTTP MCP server. It answers in event streams unless JSON is set, and
// lists one skill per page.
type Server struct {
	mu           sync.Mutex
	skills       []Skill
	instructions string
	// FullInstructions, when set, is served in place of instructions on requests carrying
	// X-Agx-Instructions: full.
	FullInstructions string
	// NoExtension leaves the extension out of the server's capabilities.
	NoExtension bool
	JSON        bool
	// Sessionless answers subscriptions/listen of the 2026-07-28 revision, and refuses the GET stream.
	Sessionless bool
	// SystemPrompts is the body of agx-hub://system-prompts, served to sessions sending
	// X-Agx-System-Prompts: 1, as agx hub does; empty serves no such resource.
	SystemPrompts string
	// Calls records the arguments of each hub_put_system_prompt call such a session made.
	Calls []json.RawMessage
	// Lists counts skills/list requests.
	Lists   atomic.Int32
	streams map[chan []byte]struct{}
}

func New(skills ...Skill) *Server { return &Server{skills: skills} }

// Lock and Unlock guard the fields a test reads while the server runs, such as Calls.
func (s *Server) Lock()   { s.mu.Lock() }
func (s *Server) Unlock() { s.mu.Unlock() }

// SetSkills replaces what the server serves.
func (s *Server) SetSkills(skills ...Skill) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.skills = skills
}

// SetInstructions replaces the instructions initialize answers with.
func (s *Server) SetInstructions(text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.instructions = text
}

// SetFullInstructions replaces the instructions initialize answers with when X-Agx-Instructions: full is sent.
func (s *Server) SetFullInstructions(text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.FullInstructions = text
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodGet:
		if s.Sessionless || r.Header.Get("Mcp-Session-Id") == "" {
			http.Error(w, "no stream", http.StatusMethodNotAllowed)
			return
		}
		s.stream(w, r, nil)
		return
	}
	var req struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	body, _ := io.ReadAll(r.Body)
	if json.Unmarshal(body, &req) != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if req.ID == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	if req.Method == "subscriptions/listen" {
		if !s.Sessionless || r.Header.Get("Mcp-Protocol-Version") != "2026-07-28" {
			http.Error(w, "unsupported protocol version", http.StatusBadRequest)
			return
		}
		// The revision requires every request to name its method in a header, as the MCP SDK checks.
		if r.Header.Get("Mcp-Method") != req.Method {
			http.Error(w, "missing or mismatched Mcp-Method header", http.StatusBadRequest)
			return
		}
		ack, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"method":  "notifications/subscriptions/acknowledged",
			"params": map[string]any{
				"_meta":         map[string]any{"io.modelcontextprotocol/subscriptionId": req.ID},
				"notifications": map[string]any{"resourcesListChanged": true},
			},
		})
		s.stream(w, r, ack)
		return
	}
	if !s.Sessionless && req.Method != "initialize" && r.Header.Get("Mcp-Session-Id") == "" {
		http.Error(w, "session required", http.StatusBadRequest)
		return
	}
	result, rpcErr := s.handle(req.Method, req.Params, r.Header)
	response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
	if rpcErr != nil {
		response["error"] = rpcErr
	} else {
		response["result"] = result
	}
	b, _ := json.Marshal(response)
	if req.Method == "initialize" {
		w.Header().Set("Mcp-Session-Id", "fake-session")
	}
	if s.JSON {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(b)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	_, _ = fmt.Fprintf(
		w,
		"event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{}}\n\n",
	)
	_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", b)
}

func (s *Server) handle(method string, params json.RawMessage, header http.Header) (any, map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch method {
	case "initialize":
		capabilities := map[string]any{"resources": map[string]any{"subscribe": true, "listChanged": true}}
		if !s.NoExtension {
			capabilities["extensions"] = map[string]any{"io.modelcontextprotocol/skills": map[string]any{}}
		}
		res := map[string]any{
			"protocolVersion": "2025-11-25",
			"capabilities":    capabilities,
			"serverInfo":      map[string]any{"name": "skills", "version": "1"},
		}
		instructions := s.instructions
		if header.Get("X-Agx-Instructions") == "full" && s.FullInstructions != "" {
			instructions = s.FullInstructions
		}
		if instructions != "" {
			res["instructions"] = instructions
		}
		return res, nil
	case "resources/subscribe":
		return map[string]any{}, nil
	case "skills/list":
		s.Lists.Add(1)
		var p struct {
			Cursor string `json:"cursor"`
		}
		_ = json.Unmarshal(params, &p)
		page := 0
		_, _ = fmt.Sscan(p.Cursor, &page)
		result := map[string]any{"skills": []any{}}
		if page < len(s.skills) {
			result["skills"] = []any{s.entry(s.skills[page])}
		}
		if page+1 < len(s.skills) {
			result["nextCursor"] = fmt.Sprint(page + 1)
		}
		return result, nil
	case "resources/read":
		var p struct {
			URI string `json:"uri"`
		}
		_ = json.Unmarshal(params, &p)
		if p.URI == "agx-hub://system-prompts" && s.SystemPrompts != "" && header.Get("X-Agx-System-Prompts") == "1" {
			return map[string]any{"contents": []any{map[string]any{"uri": p.URI, "text": s.SystemPrompts}}}, nil
		}
		for _, skill := range s.skills {
			if rel, ok := strings.CutPrefix(p.URI, "skill://"+skill.Dir+"/"); ok {
				if content, ok := skill.Files[rel]; ok {
					return map[string]any{"contents": []any{map[string]any{"uri": p.URI, "text": content}}}, nil
				}
			}
		}
		return nil, map[string]any{"code": -32002, "message": "resource not found"}
	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		_ = json.Unmarshal(params, &p)
		if p.Name == "hub_put_system_prompt" && header.Get("X-Agx-System-Prompts") == "1" {
			s.Calls = append(s.Calls, p.Arguments)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "ok"}}}, nil
		}
		return nil, map[string]any{"code": -32602, "message": "unknown tool"}
	}
	return nil, map[string]any{"code": -32601, "message": "method not found"}
}

func (s *Server) entry(skill Skill) map[string]any {
	resources := []any{}
	for _, rel := range slices.Sorted(maps.Keys(skill.Files)) {
		content := skill.Files[rel]
		if skill.Corrupt && rel == "SKILL.md" {
			content += "changed"
		}
		sum := sha256.Sum256([]byte(content))
		resources = append(resources, map[string]any{
			"uri":    "skill://" + skill.Dir + "/" + rel,
			"digest": "sha256:" + hex.EncodeToString(sum[:]),
			"size":   len(content),
		})
	}
	entry := map[string]any{
		"uri":         "skill://" + skill.Dir + "/SKILL.md",
		"frontmatter": map[string]any{"name": skill.Name, "description": skill.Description},
		"resources":   resources,
	}
	if skill.Dynamic {
		entry["resources"] = "dynamic"
	}
	return entry
}

// Document is a SKILL.md for name and description, with body.
func Document(name, description, body string) string {
	return "---\nname: " + name + "\ndescription: " + description + "\n---\n" + body + "\n"
}

// stream holds an event stream open, sending first, then what Notify sends, until Drop or the
// client ends it.
func (s *Server) stream(w http.ResponseWriter, r *http.Request, first []byte) {
	messages := make(chan []byte, 16)
	s.mu.Lock()
	if s.streams == nil {
		s.streams = map[chan []byte]struct{}{}
	}
	s.streams[messages] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		if _, open := s.streams[messages]; open {
			delete(s.streams, messages)
			close(messages)
		}
		s.mu.Unlock()
	}()
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	if first != nil {
		_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", first)
	}
	if flusher != nil {
		flusher.Flush()
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case message, ok := <-messages:
			if !ok {
				return
			}
			_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", message)
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}

// Notify sends a notification on every open stream.
func (s *Server) Notify(method string, params any) {
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
	s.mu.Lock()
	defer s.mu.Unlock()
	for messages := range s.streams {
		messages <- b
	}
}

// Drop ends every open stream.
func (s *Server) Drop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for messages := range s.streams {
		delete(s.streams, messages)
		close(messages)
	}
}

// Streams is how many streams are open.
func (s *Server) Streams() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.streams)
}
