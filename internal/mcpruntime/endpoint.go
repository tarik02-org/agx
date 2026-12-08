package mcpruntime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tarik02-org/agx/internal/auth"
	"github.com/tarik02-org/agx/internal/config"
)

const (
	maxSessions = 8
	// Harnesses rarely DELETE their sessions, so abandoned ones would otherwise
	// hold one of the session slots and, for stdio, a child process forever.
	sessionIdleTimeout = 30 * time.Minute
	// A stdio server whose session ends gets its input closed, then, after inputGrace, a
	// termination request, and after terminateGrace more it is killed.
	inputGrace     = 2 * time.Second
	terminateGrace = time.Second
)

var (
	errEndpointClosed = errors.New("launch ended")
	errSessionGone    = errors.New("session ended")
)

// needsAuth marks failures that logging in or storing a secret can fix.
type needsAuth struct{ error }

func (e needsAuth) Unwrap() error { return e.error }

type Endpoint struct {
	mu             sync.Mutex
	id             config.ID
	ctx            context.Context
	cancel         context.CancelFunc
	definition     config.MCPServer
	auth           *auth.Manager
	secrets        map[config.ID]config.Secret
	inputs         map[string]string
	shared         *Shared
	shareKey       string
	shareRoot      string
	sessions       map[string]*stdioSession
	starting       int
	remoteSessions map[string]*remoteSession
	generation     uint64
	closed         bool
	state          string
	// problem explains the latest failure for runtime views; it never contains values.
	problem string
	// instructionsDelivered is set while the launch gets the server's instructions from agx.
	instructionsDelivered atomic.Bool
}

// New returns the endpoint of MCP server id. A stdio server whose definition sets share joins
// a server of shared rooted at root: the launch directory or repository root its share mode
// keys on, empty for global; any other gets a process of shared per session. Without shared,
// the endpoint runs its processes itself.
func New(
	ctx context.Context,
	id config.ID,
	c config.MCPServer,
	secrets map[config.ID]config.Secret,
	inputs map[string]string,
	manager *auth.Manager,
	shared *Shared,
	root string,
) *Endpoint {
	ctx, cancel := context.WithCancel(ctx)
	e := &Endpoint{
		ctx:            ctx,
		cancel:         cancel,
		id:             id,
		definition:     c,
		secrets:        secrets,
		inputs:         inputs,
		auth:           manager,
		sessions:       map[string]*stdioSession{},
		remoteSessions: map[string]*remoteSession{},
		state:          "connecting",
		shared:         shared,
		shareRoot:      root,
	}
	if shared == nil {
		e.shared = NewShared(ctx, "", nil)
	}
	e.shareKey = shareKey(id, c, root, secrets, inputs)
	go e.expireIdle()
	return e
}

// Definition is the definition the endpoint runs: the launch's, with its working directory and
// the context headers it sends.
func (e *Endpoint) Definition() config.MCPServer { return e.definition }

// State reports the endpoint state and, unless ready, why the last attempt failed.
func (e *Endpoint) State() (string, string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.state == "ready" {
		return e.state, ""
	}
	return e.state, e.problem
}

// resolve reads an injected value when a session starts, so edited files and rotated secrets
// reach new sessions. Secret failures mark the endpoint as needing authorization.
func (e *Endpoint) resolve(
	ctx context.Context,
	target string,
	v config.Value,
	inputs map[string]string,
) (string, error) {
	return v.Resolve(
		target,
		func(name string) (string, bool) {
			value, ok := inputs[name]
			return value, ok
		},
		func(id config.ID) (string, error) {
			value, err := e.auth.Value(ctx, id, e.secrets[id], e.secrets, inputs, "")
			if err != nil {
				return "", needsAuth{err}
			}
			return value, nil
		},
	)
}

// setState must be called with e.mu held.
func (e *Endpoint) setState(state, problem string) {
	if e.state != state || e.problem != problem {
		e.state, e.problem = state, problem
		e.shared.notify()
	}
}

// fail must be called with e.mu held.
func (e *Endpoint) fail(err error) {
	if e.closed {
		return
	}
	state := "failed"
	if errors.As(err, &needsAuth{}) {
		state = "needs_auth"
	}
	e.setState(state, err.Error())
}

// Close ends every session, which lets the stdio processes of none else exit, and deletes remote
// sessions upstream.
func (e *Endpoint) Close() {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return
	}
	e.setState("failed", e.problem)
	e.closed = true
	e.cancel()
	e.inputs = nil
	stdio, remote := e.takeSessionsLocked(func(int, time.Time) bool { return true })
	e.mu.Unlock()
	e.release(stdio, remote)
}

// Reset ends all sessions and the credentials cached with them while keeping the
// endpoint usable, so harnesses can reconnect after the user logs in again.
func (e *Endpoint) Reset() {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return
	}
	e.generation++
	e.setState("connecting", e.problem)
	stdio, remote := e.takeSessionsLocked(func(int, time.Time) bool { return true })
	e.mu.Unlock()
	e.release(stdio, remote)
}

func (e *Endpoint) expireIdle() {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-e.ctx.Done():
			return
		case <-ticker.C:
			e.mu.Lock()
			stdio, remote := e.takeIdleLocked()
			e.mu.Unlock()
			e.release(stdio, remote)
		}
	}
}

func (e *Endpoint) takeIdleLocked() ([]*stdioSession, []*remoteSession) {
	now := time.Now()
	return e.takeSessionsLocked(func(active int, lastUsed time.Time) bool {
		return active == 0 && now.Sub(lastUsed) > sessionIdleTimeout
	})
}

func (e *Endpoint) takeSessionsLocked(
	match func(active int, lastUsed time.Time) bool,
) ([]*stdioSession, []*remoteSession) {
	stdio := []*stdioSession{}
	for id, s := range e.sessions {
		if match(s.active, s.lastUsed) {
			delete(e.sessions, id)
			stdio = append(stdio, s)
		}
	}
	remote := []*remoteSession{}
	for id, s := range e.remoteSessions {
		if match(s.active, s.lastUsed) {
			delete(e.remoteSessions, id)
			remote = append(remote, s)
		}
	}
	return stdio, remote
}

func (e *Endpoint) release(stdio []*stdioSession, remote []*remoteSession) {
	for _, s := range stdio {
		s.close()
	}
	var wg sync.WaitGroup
	for _, s := range remote {
		if s.upstreamID == "" {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			e.deleteUpstream(s.upstreamID, s.credential, s.headers)
		}()
	}
	wg.Wait()
}

func (e *Endpoint) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost && r.Method != http.MethodGet && r.Method != http.MethodDelete {
		w.Header().Set("Allow", "POST, GET, DELETE")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024*1024)
	if r.Method == http.MethodPost {
		_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(10 * time.Second))
		defer func() { _ = http.NewResponseController(w).SetReadDeadline(time.Time{}) }()
	}
	if e.definition.Transport == "http" {
		e.serveRemote(w, r)
		return
	}
	e.serveStdio(w, r)
}

// initialRequest checks that a request without a session ID initializes one, and returns the
// protocol version it asks for.
func initialRequest(r *http.Request) (string, error) {
	if r.Method != http.MethodPost {
		return "", fmt.Errorf("session ID required")
	}
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return "", err
	}
	var msg struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(data, &msg); err != nil {
		return "", fmt.Errorf("invalid initialization request")
	}
	if msg.JSONRPC != "2.0" || msg.Method != "initialize" || len(msg.ID) == 0 || string(msg.ID) == "null" {
		return "", fmt.Errorf("expected initialize request with an ID")
	}
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if json.Unmarshal(msg.Params, &params) != nil || params.ProtocolVersion == "" {
		return "", fmt.Errorf("missing protocolVersion")
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	return params.ProtocolVersion, nil
}

// sessionlessRequest reports whether a request without a session ID uses a protocol revision
// without sessions (2026-07-28 and later): one naming a version the initialize handshake does
// not, in the MCP-Protocol-Version header or the request's _meta, on anything but initialize.
// method is the request's JSON-RPC method, empty for a GET.
func sessionlessRequest(r *http.Request) (sessionless bool, method string, err error) {
	version := r.Header.Get("Mcp-Protocol-Version")
	if r.Method != http.MethodPost {
		return version != "" && !slices.Contains(protocolVersions, version), "", nil
	}
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return false, "", err
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	var msg struct {
		Method string `json:"method"`
		Params struct {
			Meta struct {
				ProtocolVersion string `json:"io.modelcontextprotocol/protocolVersion"`
			} `json:"_meta"`
		} `json:"params"`
	}
	// A body that is no request still goes upstream under a newer version header, for the
	// upstream to judge; without one, initialRequest rejects it.
	_ = json.Unmarshal(data, &msg)
	if msg.Method == "initialize" {
		return false, msg.Method, nil
	}
	if version == "" {
		version = msg.Params.Meta.ProtocolVersion
	}
	return version != "" && !slices.Contains(protocolVersions, version), msg.Method, nil
}
