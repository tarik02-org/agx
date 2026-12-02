package daemon

import (
	"context"
	"errors"
	"sync"
	"time"

	"connectrpc.com/connect"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills"
)

const (
	// mcpSkillsWait bounds how long preparing a launch waits for a server whose skills were never
	// fetched; a slower server's skills reach the launches after it.
	mcpSkillsWait = 5 * time.Second
	// mcpSkillsFresh is how long fetched skills serve launches before a launch fetches them again,
	// in the background.
	mcpSkillsFresh = 5 * time.Minute
	// mcpSkillsTimeout bounds one fetch.
	mcpSkillsTimeout = time.Minute
)

// skillFetches runs at most one fetch per server definition, as skillDefinition keys it.
type skillFetches struct {
	mu      sync.Mutex
	running map[string]chan struct{}
}

// withMCPSkills adds to snapshot the skills its servers serving skills serve, when its harness
// materializes them, as the cache has them. Stale or missing entries are fetched again through
// endpoints, the launch's own, in the background and for as long as life lasts; with wait, a
// server never fetched before gets mcpSkillsWait to answer first. Without endpoints, only the
// cache is read. A server that fails or needs a login leaves its skills out, or as last fetched.
func (s *Server) withMCPSkills(
	ctx, life context.Context,
	snapshot *config.Snapshot,
	endpoints map[config.ID]*mcpruntime.Endpoint,
	wait bool,
) *config.Snapshot {
	servers := snapshot.MCPSkillServers()
	if len(servers) == 0 {
		return snapshot
	}
	store := mcpskills.NewStore(s.paths.Cache)
	waiting := []<-chan struct{}{}
	definitions := map[config.ID]config.MCPServer{}
	for _, id := range servers {
		endpoint := endpoints[id]
		definition := skillDefinition(snapshot, id, endpoint)
		definitions[id] = definition
		entry, ok := store.Load(id, definition)
		if endpoint == nil || ok && time.Since(entry.Attempted) < mcpSkillsFresh {
			continue
		}
		done, _ := s.fetchMCPSkills(life, store, id, definition, endpoint)
		if wait && entry.Fetched.IsZero() {
			waiting = append(waiting, done)
		}
	}
	if len(waiting) > 0 {
		deadline := time.NewTimer(mcpSkillsWait)
		defer deadline.Stop()
	wait:
		for _, done := range waiting {
			select {
			case <-done:
			case <-deadline.C:
				break wait
			case <-ctx.Done():
				break wait
			}
		}
	}
	entries := map[config.ID]mcpskills.Entry{}
	for _, id := range servers {
		if entry, ok := store.Load(id, definitions[id]); ok && !entry.Fetched.IsZero() {
			entries[id] = entry
		}
	}
	return mcpskills.With(snapshot, store, mcpskills.Choose(snapshot, entries))
}

// fetchMCPSkills fetches the skills of server id through endpoint unless a fetch of its
// definition runs already, records the outcome, and wakes the reconciler, whose resource leases
// take the skills; the channel closes when it ends, and started is false for a fetch that ran
// already.
func (s *Server) fetchMCPSkills(
	life context.Context,
	store mcpskills.Store,
	id config.ID,
	definition config.MCPServer,
	endpoint *mcpruntime.Endpoint,
) (done <-chan struct{}, started bool) {
	key := config.Digest([]any{id, definition})
	s.skillFetches.mu.Lock()
	defer s.skillFetches.mu.Unlock()
	if running, ok := s.skillFetches.running[key]; ok {
		return running, false
	}
	if s.skillFetches.running == nil {
		s.skillFetches.running = map[string]chan struct{}{}
	}
	finished := make(chan struct{})
	s.skillFetches.running[key] = finished
	go func() {
		defer func() {
			s.skillFetches.mu.Lock()
			delete(s.skillFetches.running, key)
			s.skillFetches.mu.Unlock()
			close(finished)
		}()
		ctx, cancel := context.WithTimeout(life, mcpSkillsTimeout)
		defer cancel()
		client, closeClient := handlerClient(endpoint)
		skills, err := mcpskills.Fetch(ctx, client, handlerURL)
		closeClient()
		if life.Err() != nil {
			// The launch ended; its endpoint's failure says nothing about the server.
			return
		}
		needsLogin := false
		if err != nil {
			var rpc *connect.Error
			if failure := mcpFailure(ctx, id, definition, endpoint, err); errors.As(failure, &rpc) {
				err, needsLogin = errors.New(rpc.Message()), rpc.Code() == connect.CodeUnauthenticated
			}
		}
		if _, saveErr := store.Save(id, definition, skills, err, needsLogin, time.Now()); saveErr == nil {
			s.edited.notify()
		}
	}()
	return finished, true
}

// skillDefinition is the definition the skills of server id of snapshot are kept and fetched
// under (mcpskills.Definition): from the context headers endpoint sends, when the launch has
// one, which follow where its servers run.
func skillDefinition(snapshot *config.Snapshot, id config.ID, endpoint *mcpruntime.Endpoint) config.MCPServer {
	if endpoint == nil {
		return mcpskills.Definition(snapshot, id)
	}
	return mcpskills.Sent(snapshot.Config.MCP[id], endpoint.Definition())
}
