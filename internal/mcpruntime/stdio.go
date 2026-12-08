package mcpruntime

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tarik02-org/agx/internal/auth"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/securefs"
)

// stdioSession is a harness session on a stdio server's process: one it shares, or its own.
type stdioSession struct {
	transport  *mcp.StreamableServerTransport
	downstream mcp.Connection
	client     *sharedClient
	cancel     context.CancelFunc
	done       sync.Once
	ended      chan struct{}
	active     int
	lastUsed   time.Time
}

// close ends the session without waiting for its server, which stops once no session uses it.
func (s *stdioSession) close() {
	s.done.Do(func() { s.cancel(); s.client.end(); _ = s.downstream.Close(); close(s.ended) })
}

func (e *Endpoint) serveStdio(w http.ResponseWriter, r *http.Request) {
	id := r.Header.Get("Mcp-Session-Id")
	var s *stdioSession
	if id == "" {
		version, err := initialRequest(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if !slices.Contains(protocolVersions, version) {
			http.Error(w, "stdio bridge supports MCP through "+sharedProtocol, http.StatusBadRequest)
			return
		}
		id, s = e.openStdio(w)
		if s == nil {
			return
		}
	} else {
		e.mu.Lock()
		if e.closed {
			e.mu.Unlock()
			http.Error(w, "launch ended", http.StatusUnauthorized)
			return
		}
		s = e.sessions[id]
		if s == nil {
			e.mu.Unlock()
			http.Error(w, "session not found for this endpoint", http.StatusNotFound)
			return
		}
		s.active++
		s.lastUsed = time.Now()
		e.mu.Unlock()
	}
	defer func() {
		e.mu.Lock()
		s.active--
		s.lastUsed = time.Now()
		e.mu.Unlock()
	}()
	if r.Method == http.MethodDelete {
		e.mu.Lock()
		if e.sessions[id] == s {
			delete(e.sessions, id)
		}
		e.mu.Unlock()
		s.close()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method == http.MethodGet && !strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		http.Error(w, "GET requires text/event-stream", http.StatusNotAcceptable)
		return
	}
	w.Header().Set("Mcp-Session-Id", id)
	s.transport.ServeHTTP(w, r)
}

// openStdio starts a session outside e.mu, holding a slot via e.starting so
// credential helpers and process startup do not block other sessions. The
// returned session is already marked active.
func (e *Endpoint) openStdio(w http.ResponseWriter) (string, *stdioSession) {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		http.Error(w, "launch ended", http.StatusUnauthorized)
		return "", nil
	}
	idleStdio, idleRemote := e.takeIdleLocked()
	if len(e.sessions)+e.starting >= maxSessions {
		e.mu.Unlock()
		go e.release(idleStdio, idleRemote)
		http.Error(w, "too many sessions for this MCP server", http.StatusTooManyRequests)
		return "", nil
	}
	e.starting++
	generation := e.generation
	inputs := e.inputs
	e.mu.Unlock()
	go e.release(idleStdio, idleRemote)

	id := securefs.Token()
	s, err := e.join(id, inputs)
	e.mu.Lock()
	defer e.mu.Unlock()
	e.starting--
	if err != nil {
		if e.closed {
			http.Error(w, "launch ended", http.StatusUnauthorized)
			return "", nil
		}
		e.fail(err)
		http.Error(
			w,
			"upstream connection failed; check the MCP server command and credential source",
			http.StatusBadGateway,
		)
		return "", nil
	}
	select {
	case <-s.ended:
		e.fail(errors.New("upstream process exited during startup"))
		http.Error(
			w,
			"upstream connection failed; check the MCP server command and credential source",
			http.StatusBadGateway,
		)
		return "", nil
	default:
	}
	if e.closed || e.generation != generation {
		go s.close()
		if e.closed {
			http.Error(w, "launch ended", http.StatusUnauthorized)
		} else {
			http.Error(w, "MCP server was reset; retry", http.StatusServiceUnavailable)
		}
		return "", nil
	}
	s.active = 1
	s.lastUsed = time.Now()
	e.sessions[id] = s
	e.setState("ready", "")
	return id, s
}

// process is a running stdio MCP server.
type process struct {
	pid     int
	started time.Time
	conn    mcp.Connection
	// cancel starts its shutdown; kill ends its process tree at once.
	cancel context.CancelFunc
	kill   func()
	exited chan struct{}
}

// startProcess starts the server's command under base, resolving its environment with resolve.
// Cancelling base, or the returned cancel, closes the server's input, then terminates and
// kills it.
func (e *Endpoint) startProcess(base, resolve context.Context, inputs map[string]string) (*process, error) {
	ctx, cancel := context.WithCancel(base)
	cmd := exec.CommandContext(ctx, e.definition.Command[0], e.definition.Command[1:]...)
	cmd.Dir = e.definition.Cwd
	cmd.Env = auth.SystemEnvironment()
	for name, v := range e.definition.Environment {
		value, err := e.resolve(resolve, fmt.Sprintf("mcp %s environment %s", e.id, name), v, inputs)
		if err != nil {
			cancel()
			return nil, err
		}
		cmd.Env = append(cmd.Env, name+"="+value)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	// Most stdio servers exit when their input ends; a termination request and then a kill of
	// their group cover those that do not, and WaitDelay those that escaped the group.
	cmd.Cancel = func() error {
		_ = stdin.Close()
		return nil
	}
	cmd.WaitDelay = inputGrace + 2*terminateGrace
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, err
	}
	// Upstream stderr is deliberately not copied: it can contain credentials.
	group, err := platform.Start(cmd)
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		cancel()
		return nil, err
	}
	context.AfterFunc(ctx, func() {
		time.AfterFunc(inputGrace, group.Terminate)
		time.AfterFunc(inputGrace+terminateGrace, group.Kill)
	})
	conn, err := (&mcp.IOTransport{Reader: stdout, Writer: stdin}).Connect(ctx)
	if err != nil {
		group.Kill()
		_ = group.Wait()
		cancel()
		return nil, err
	}
	exited := make(chan struct{})
	go func() {
		_ = group.Wait()
		close(exited)
	}()
	return &process{
		pid:     cmd.Process.Pid,
		started: time.Now(),
		conn:    conn,
		cancel:  cancel,
		kill:    group.Kill,
		exited:  exited,
	}, nil
}

// join opens session id on the endpoint's server process, starting the process when none runs
// for its share key; a server that shares no process gets one for the session alone.
func (e *Endpoint) join(id string, inputs map[string]string) (*stdioSession, error) {
	ctx, cancel := context.WithCancel(e.ctx)
	joinCtx, stopJoin := context.WithTimeout(ctx, sharedStartTimeout)
	key := e.shareKey
	if e.definition.ShareMode() == config.ShareNone {
		key += "/" + id
	}
	server, err := e.shared.join(joinCtx, e, key, inputs)
	stopJoin()
	if err != nil {
		cancel()
		return nil, err
	}
	t := &mcp.StreamableServerTransport{SessionID: id}
	down, err := t.Connect(ctx)
	if err != nil {
		server.unreserve()
		cancel()
		return nil, err
	}
	client, err := server.attach(ctx, down)
	if err != nil {
		_ = down.Close()
		cancel()
		return nil, err
	}
	s := &stdioSession{transport: t, downstream: down, client: client, cancel: cancel, ended: make(chan struct{})}
	go func() {
		<-client.Ended()
		e.sessionEnded(id, s)
	}()
	return s, nil
}

// Process is a running stdio MCP server process, for runtime views.
type Process struct {
	ID        config.ID
	PID       int
	Directory string
	// Share is the server's share mode; Root is the directory a shared process is keyed on.
	Share    string
	Root     string
	Sessions int
	Started  time.Time
	// StopsAt is when an idle shared process stops; zero while sessions use it.
	StopsAt time.Time
}

// Processes lists the IDs of the processes the endpoint's sessions use.
func (e *Endpoint) Processes() []int {
	e.mu.Lock()
	defer e.mu.Unlock()
	pids := []int{}
	for _, s := range e.sessions {
		if pid := s.client.server.pid(); pid != 0 {
			pids = append(pids, pid)
		}
	}
	return pids
}

// sessionEnded forgets session id once its process exited or it left its shared server.
func (e *Endpoint) sessionEnded(id string, s *stdioSession) {
	s.close()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.sessions[id] == s {
		delete(e.sessions, id)
	}
	// Sessions that go on serving keep the server connected.
	if !e.closed && len(e.sessions) == 0 {
		e.setState("connecting", e.problem)
	}
}
