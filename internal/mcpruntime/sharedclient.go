package mcpruntime

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// sharedClient is a harness session, or agx's own client session, on a shared server.
type sharedClient struct {
	server *sharedServer
	ctx    context.Context
	down   mcp.Connection
	ended  chan struct{}
	once   sync.Once
	// Guarded by server.mu.
	initialized   bool
	level         string
	subscriptions map[string]bool
}

// Ended closes once the client session left its server, by detaching or because the server
// stopped.
func (c *sharedClient) Ended() <-chan struct{} { return c.ended }

func (c *sharedClient) write(message jsonrpc.Message) {
	// Delivery is best effort, as for unshared servers: a client without an open stream
	// misses notifications, and a response whose request stream disconnected is dropped.
	_ = c.down.Write(c.ctx, message)
}

func (c *sharedClient) reply(id jsonrpc.ID, result any) {
	data, err := json.Marshal(result)
	if err != nil {
		c.fail(id, jsonrpc.CodeInternalError, err.Error())
		return
	}
	c.write(&jsonrpc.Response{ID: id, Result: data})
}

func (c *sharedClient) fail(id jsonrpc.ID, code int64, message string) {
	c.write(&jsonrpc.Response{ID: id, Error: &jsonrpc.Error{Code: code, Message: message}})
}

func (c *sharedClient) read() {
	defer c.end()
	for {
		message, err := c.down.Read(c.ctx)
		if err != nil {
			return
		}
		if c.server.exclusive {
			if c.server.process.conn.Write(c.server.shared.ctx, message) != nil {
				return
			}
			continue
		}
		// Responses would answer server requests, which shared servers never pass to clients.
		if r, ok := message.(*jsonrpc.Request); ok {
			c.handle(r)
		}
	}
}

func (c *sharedClient) handle(r *jsonrpc.Request) {
	s := c.server
	if !r.IsCall() {
		// The client's initialized, roots, and progress notifications concern its own
		// session, which agx answers for; only cancellation reaches upstream.
		if r.Method == "notifications/cancelled" {
			c.cancel(r)
		}
		return
	}
	switch r.Method {
	case "initialize":
		c.initializeSession(r)
	case "ping":
		c.reply(r.ID, map[string]any{})
	case "logging/setLevel":
		var params struct {
			Level string `json:"level"`
		}
		if json.Unmarshal(r.Params, &params) != nil || !slices.Contains(logLevels, params.Level) {
			c.fail(r.ID, jsonrpc.CodeInvalidParams, "unknown logging level")
			return
		}
		s.mu.Lock()
		c.level = params.Level
		s.updateLevelLocked()
		s.mu.Unlock()
		c.reply(r.ID, map[string]any{})
	case "resources/subscribe":
		c.subscribe(r)
	case "resources/unsubscribe":
		c.unsubscribe(r)
	case "tools/list", "tools/call",
		"resources/list", "resources/templates/list", "resources/read",
		"prompts/list", "prompts/get",
		"completion/complete":
		c.forward(r, nil)
	default:
		c.fail(r.ID, jsonrpc.CodeMethodNotFound, "method not supported for shared MCP servers")
	}
}

// initializeSession answers with the upstream result at the version the client asked for;
// the bridge checked the client's version when the session started.
func (c *sharedClient) initializeSession(r *jsonrpc.Request) {
	s := c.server
	s.mu.Lock()
	again := c.initialized
	c.initialized = true
	s.mu.Unlock()
	if again {
		c.fail(r.ID, jsonrpc.CodeInvalidRequest, "session already initialized")
		return
	}
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	_ = json.Unmarshal(r.Params, &params)
	result := map[string]json.RawMessage{}
	for key, value := range s.initialize {
		result[key] = value
	}
	if slices.Contains(protocolVersions, params.ProtocolVersion) {
		result["protocolVersion"], _ = json.Marshal(params.ProtocolVersion)
	}
	c.reply(r.ID, result)
}

// forward sends a client request upstream under a new ID, its progress token too, and
// answers the client under its own ID.
func (c *sharedClient) forward(r *jsonrpc.Request, after func(*jsonrpc.Response)) {
	s := c.server
	call := &pendingCall{client: c, id: r.ID, after: after}
	params := r.Params
	var fields map[string]json.RawMessage
	if json.Unmarshal(r.Params, &fields) == nil {
		var meta map[string]json.RawMessage
		if json.Unmarshal(fields["_meta"], &meta) == nil && len(meta["progressToken"]) > 0 {
			s.mu.Lock()
			s.next++
			token, _ := json.Marshal(fmt.Sprintf("agx-progress-%d", s.next))
			s.progress[string(token)] = progressRoute{client: c, token: meta["progressToken"]}
			s.mu.Unlock()
			call.progress = string(token)
			meta["progressToken"] = token
			fields["_meta"], _ = json.Marshal(meta)
			params, _ = json.Marshal(fields)
		}
	}
	if err := s.send(&jsonrpc.Request{Method: r.Method, Params: params}, call); err != nil {
		c.fail(r.ID, jsonrpc.CodeInternalError, "shared MCP server unavailable")
	}
}

// cancel forwards the client's cancellation of one of its own requests.
func (c *sharedClient) cancel(r *jsonrpc.Request) {
	var params map[string]json.RawMessage
	if json.Unmarshal(r.Params, &params) != nil {
		return
	}
	var raw any
	if json.Unmarshal(params["requestId"], &raw) != nil {
		return
	}
	requestID, err := jsonrpc.MakeID(raw)
	if err != nil {
		return
	}
	s := c.server
	s.mu.Lock()
	var upstream jsonrpc.ID
	for id, call := range s.pending {
		if call.client == c && call.id == requestID {
			upstream = id
			break
		}
	}
	s.mu.Unlock()
	if !upstream.IsValid() {
		return
	}
	params["requestId"], _ = json.Marshal(upstream.Raw())
	data, _ := json.Marshal(params)
	_ = s.process.conn.Write(s.shared.ctx, &jsonrpc.Request{Method: r.Method, Params: data})
}

func subscriptionURI(r *jsonrpc.Request) (string, bool) {
	var params struct {
		URI string `json:"uri"`
	}
	if json.Unmarshal(r.Params, &params) != nil || params.URI == "" {
		return "", false
	}
	return params.URI, true
}

// subscribe subscribes upstream for the first client of a URI only, and undoes the count
// when upstream refuses.
func (c *sharedClient) subscribe(r *jsonrpc.Request) {
	uri, ok := subscriptionURI(r)
	if !ok {
		c.fail(r.ID, jsonrpc.CodeInvalidParams, "uri required")
		return
	}
	s := c.server
	s.mu.Lock()
	if c.subscriptions[uri] {
		s.mu.Unlock()
		c.reply(r.ID, map[string]any{})
		return
	}
	c.subscriptions[uri] = true
	s.subscriptions[uri]++
	first := s.subscriptions[uri] == 1
	s.mu.Unlock()
	if !first {
		c.reply(r.ID, map[string]any{})
		return
	}
	c.forward(r, func(response *jsonrpc.Response) {
		if response.Error == nil {
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if c.subscriptions[uri] {
			delete(c.subscriptions, uri)
			s.dropSubscriptionLocked(uri)
		}
	})
}

func (c *sharedClient) unsubscribe(r *jsonrpc.Request) {
	uri, ok := subscriptionURI(r)
	if !ok {
		c.fail(r.ID, jsonrpc.CodeInvalidParams, "uri required")
		return
	}
	s := c.server
	s.mu.Lock()
	last := false
	if c.subscriptions[uri] {
		delete(c.subscriptions, uri)
		s.subscriptions[uri]--
		if s.subscriptions[uri] <= 0 {
			delete(s.subscriptions, uri)
			last = true
		}
	}
	s.mu.Unlock()
	if last {
		c.forward(r, nil)
		return
	}
	c.reply(r.ID, map[string]any{})
}

// dropSubscriptionLocked releases one client's subscription to uri, unsubscribing upstream
// when it was the last.
func (s *sharedServer) dropSubscriptionLocked(uri string) {
	s.subscriptions[uri]--
	if s.subscriptions[uri] > 0 {
		return
	}
	delete(s.subscriptions, uri)
	params, _ := json.Marshal(map[string]string{"uri": uri})
	go func() { _ = s.send(&jsonrpc.Request{Method: "resources/unsubscribe", Params: params}, &pendingCall{}) }()
}

// end detaches the client: its requests in flight are forgotten, its subscriptions and
// logging level released, and the server goes idle once no client is left.
func (c *sharedClient) end() {
	c.once.Do(func() {
		s := c.server
		s.mu.Lock()
		delete(s.clients, c)
		for id, call := range s.pending {
			if call.client == c {
				call.client = nil
				if call.progress != "" {
					delete(s.progress, call.progress)
					call.progress = ""
				}
				s.pending[id] = call
			}
		}
		for uri := range c.subscriptions {
			s.dropSubscriptionLocked(uri)
		}
		c.subscriptions = map[string]bool{}
		c.level = ""
		s.updateLevelLocked()
		s.idleLocked()
		s.mu.Unlock()
		close(c.ended)
	})
}
