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
	mu     sync.Mutex
	skills []Skill
	// NoExtension leaves the extension out of the server's capabilities.
	NoExtension bool
	JSON        bool
	// Lists counts skills/list requests.
	Lists atomic.Int32
}

func New(skills ...Skill) *Server { return &Server{skills: skills} }

// SetSkills replaces what the server serves.
func (s *Server) SetSkills(skills ...Skill) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.skills = skills
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodDelete {
		w.WriteHeader(http.StatusNoContent)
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
	result, rpcErr := s.handle(req.Method, req.Params)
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

func (s *Server) handle(method string, params json.RawMessage) (any, map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch method {
	case "initialize":
		capabilities := map[string]any{"resources": map[string]any{}}
		if !s.NoExtension {
			capabilities["extensions"] = map[string]any{"io.modelcontextprotocol/skills": map[string]any{}}
		}
		return map[string]any{
			"protocolVersion": "2025-11-25",
			"capabilities":    capabilities,
			"serverInfo":      map[string]any{"name": "skills", "version": "1"},
		}, nil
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
		for _, skill := range s.skills {
			if rel, ok := strings.CutPrefix(p.URI, "skill://"+skill.Dir+"/"); ok {
				if content, ok := skill.Files[rel]; ok {
					return map[string]any{"contents": []any{map[string]any{"uri": p.URI, "text": content}}}, nil
				}
			}
		}
		return nil, map[string]any{"code": -32002, "message": "resource not found"}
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
