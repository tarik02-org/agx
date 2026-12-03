package daemon

import (
	"context"
	"errors"
	"sync"
	"time"

	"connectrpc.com/connect"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills"
)

const (
	// mcpSkillsWait bounds how long preparing a launch waits for servers whose skills or
	// instructions were never fetched; a slower server's reach the launches after it.
	mcpSkillsWait = 5 * time.Second
	// mcpSkillsFresh is how long what a server served stays for launches before a launch fetches
	// it again, in the background.
	mcpSkillsFresh = 5 * time.Minute
	// mcpSkillsTimeout bounds one fetch.
	mcpSkillsTimeout = time.Minute
)

// fetches runs at most one fetch per server definition, as skillDefinition keys it.
type fetches struct {
	mu      sync.Mutex
	running map[string]chan struct{}
}

// start runs fetch in the background unless a fetch for key runs already; the channel closes
// when that fetch ends, and started is false for a fetch that ran already.
func (f *fetches) start(key string, fetch func()) (done <-chan struct{}, started bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if running, ok := f.running[key]; ok {
		return running, false
	}
	if f.running == nil {
		f.running = map[string]chan struct{}{}
	}
	finished := make(chan struct{})
	f.running[key] = finished
	go func() {
		defer func() {
			f.mu.Lock()
			delete(f.running, key)
			f.mu.Unlock()
			close(finished)
		}()
		fetch()
	}()
	return finished, true
}

// withMCPServed adds to snapshot what its servers serve agx, as the cache has it: the skills of
// servers serving skills, when its harness materializes them, and the instructions of servers
// whose instructions agx delivers. Stale or missing entries are fetched again through endpoints,
// the launch's own, in the background and for as long as life lasts; with wait, servers never
// fetched before get mcpSkillsWait, together, to answer first. Without endpoints, only the cache
// is read. A server that fails or needs a login leaves its skills and instructions out, or as
// last fetched. Each endpoint is told whether the launch gets its server's instructions from agx.
func (s *Server) withMCPServed(
	ctx, life context.Context,
	snapshot *config.Snapshot,
	endpoints map[config.ID]*mcpruntime.Endpoint,
	wait bool,
) *config.Snapshot {
	skillServers, instructionServers := snapshot.MCPSkillServers(), snapshot.MCPInstructionsServers()
	skills, instructions := mcpskills.NewStore(s.paths.Cache), mcpinstructions.NewStore(s.paths.Cache)
	waiting := []<-chan struct{}{}
	definitions := map[config.ID]config.MCPServer{}
	for _, id := range instructionServers {
		endpoint := endpoints[id]
		if wait && endpoint != nil {
			// Tell the upstream that agx is delivering instructions natively before any cold-cache
			// skills fetch runs alongside this one, so it omits any synthetic overflow skill.
			endpoint.SetInstructionsDelivered(true)
		}
	}
	for _, id := range skillServers {
		endpoint := endpoints[id]
		definition := skillDefinition(snapshot, id, endpoint)
		definitions[id] = definition
		entry, ok := skills.Load(id, definition)
		if endpoint == nil || ok && time.Since(entry.Attempted) < mcpSkillsFresh {
			continue
		}
		done, _ := s.fetchMCPSkills(life, skills, id, definition, endpoint)
		if wait && entry.Fetched.IsZero() {
			waiting = append(waiting, done)
		}
	}
	for _, id := range instructionServers {
		endpoint := endpoints[id]
		definition, ok := definitions[id]
		if !ok {
			definition = skillDefinition(snapshot, id, endpoint)
			definitions[id] = definition
		}
		entry, ok := instructions.Load(id, definition)
		if endpoint == nil || ok && time.Since(entry.Attempted) < mcpSkillsFresh {
			continue
		}
		done, _ := s.fetchMCPInstructions(life, instructions, id, definition, endpoint)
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
	if len(skillServers) > 0 {
		entries := map[config.ID]mcpskills.Entry{}
		for _, id := range skillServers {
			if entry, ok := skills.Load(id, definitions[id]); ok && !entry.Fetched.IsZero() {
				entries[id] = entry
			}
		}
		snapshot = mcpskills.With(snapshot, skills, mcpskills.Choose(snapshot, entries))
	}
	if len(instructionServers) > 0 {
		entries := map[config.ID]mcpinstructions.Entry{}
		for _, id := range instructionServers {
			if entry, ok := instructions.Load(id, definitions[id]); ok && !entry.Fetched.IsZero() {
				entries[id] = entry
			}
		}
		snapshot = mcpinstructions.With(snapshot, entries)
	}
	delivered := mcpinstructions.Delivered(snapshot)
	for id, endpoint := range endpoints {
		endpoint.SetInstructionsDelivered(delivered[id])
	}
	return snapshot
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
	return s.skillFetches.start(config.Digest([]any{id, definition}), func() {
		ctx, cancel := context.WithTimeout(life, mcpSkillsTimeout)
		defer cancel()
		client, closeClient := handlerClient(endpoint)
		skills, err := mcpskills.Fetch(ctx, client, handlerURL)
		closeClient()
		if life.Err() != nil {
			// The launch ended; its endpoint's failure says nothing about the server.
			return
		}
		needsLogin, err := fetchFailure(ctx, id, definition, endpoint, err)
		if _, saveErr := store.Save(id, definition, skills, err, needsLogin, time.Now()); saveErr == nil {
			s.edited.notify()
		}
	})
}

// fetchMCPInstructions is fetchMCPSkills for the instructions of server id.
func (s *Server) fetchMCPInstructions(
	life context.Context,
	store mcpinstructions.Store,
	id config.ID,
	definition config.MCPServer,
	endpoint *mcpruntime.Endpoint,
) (done <-chan struct{}, started bool) {
	return s.instructionFetches.start(config.Digest([]any{id, definition}), func() {
		ctx, cancel := context.WithTimeout(life, mcpSkillsTimeout)
		defer cancel()
		client, closeClient := handlerClient(endpoint)
		text, err := mcpinstructions.Fetch(ctx, client, handlerURL)
		closeClient()
		if life.Err() != nil {
			return
		}
		needsLogin, err := fetchFailure(ctx, id, definition, endpoint, err)
		previous, _ := store.Load(id, definition)
		saved, saveErr := store.Save(id, definition, text, err, needsLogin, time.Now())
		// Only changed instructions need leases to take them.
		if saveErr == nil && (saved.Instructions != previous.Instructions || saved.Error != previous.Error) {
			s.edited.notify()
		}
	})
}

// fetchFailure explains a failed fetch as agx mcp call would, and whether a login fixes it.
func fetchFailure(
	ctx context.Context,
	id config.ID,
	definition config.MCPServer,
	endpoint *mcpruntime.Endpoint,
	err error,
) (needsLogin bool, failure error) {
	if err == nil {
		return false, nil
	}
	var rpc *connect.Error
	if failure := mcpFailure(ctx, id, definition, endpoint, err); errors.As(failure, &rpc) {
		return rpc.Code() == connect.CodeUnauthenticated, errors.New(rpc.Message())
	}
	return false, err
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
