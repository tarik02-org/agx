// Package mcpserved gives launches what their MCP servers serve agx, skills and instructions,
// from the cache, and fetches it again as it goes stale and as the servers announce changes.
package mcpserved

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"time"

	"connectrpc.com/connect"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/mcpsysprompts"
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

// Fetcher fetches what MCP servers serve agx into the cache, and follows the servers running
// launches use.
type Fetcher struct {
	ctx   context.Context
	cache string
	// fetched is told of each fetch that changed what launches take.
	fetched func()
	// uses lists what running launches use.
	uses                func() []Use
	skillFetches        fetches
	instructionFetches  fetches
	systemPromptFetches fetches
	watches             watches
}

// Use is a running launch's snapshot, endpoints and life.
type Use struct {
	Snapshot  *config.Snapshot
	Endpoints map[config.ID]*mcpruntime.Endpoint
	Life      context.Context
}

// New makes a Fetcher keeping its entries under cache; its watches end with ctx. fetched is told
// of each fetch that changed what launches take, and uses lists what running launches use.
func New(ctx context.Context, cache string, fetched func(), uses func() []Use) *Fetcher {
	return &Fetcher{ctx: ctx, cache: cache, fetched: fetched, uses: uses}
}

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

// With adds to snapshot what its servers serve agx, as the cache has it: the skills of
// servers serving skills, when its harness materializes them, and the instructions of servers
// whose instructions agx delivers. Stale or missing entries are fetched again through endpoints,
// the launch's own, in the background and for as long as life lasts; with wait, servers never
// fetched before get mcpSkillsWait, together, to answer first. Without endpoints, only the cache
// is read. A server that fails or needs a login leaves its skills and instructions out, or as
// last fetched. Each endpoint is told whether the launch gets its server's instructions from agx.
func (f *Fetcher) With(
	ctx, life context.Context,
	snapshot *config.Snapshot,
	endpoints map[config.ID]*mcpruntime.Endpoint,
	wait bool,
) *config.Snapshot {
	skillServers, instructionServers := snapshot.MCPSkillServers(), snapshot.MCPInstructionsServers()
	systemPromptServers := snapshot.MCPSystemPromptServers()
	skills, instructions := mcpskills.NewStore(f.cache), mcpinstructions.NewStore(f.cache)
	systemPrompts := mcpsysprompts.NewStore(f.cache)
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
		done, _ := f.fetchSkills(life, skills, id, definition, endpoint)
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
		done, _ := f.fetchInstructions(life, instructions, id, definition, endpoint)
		if wait && entry.Fetched.IsZero() {
			waiting = append(waiting, done)
		}
	}
	for _, id := range systemPromptServers {
		endpoint := endpoints[id]
		definition, ok := definitions[id]
		if !ok {
			definition = skillDefinition(snapshot, id, endpoint)
			definitions[id] = definition
		}
		entry, ok := systemPrompts.Load(id, definition)
		if endpoint == nil || ok && time.Since(entry.Attempted) < mcpSkillsFresh {
			continue
		}
		done, _ := f.fetchSystemPrompts(life, systemPrompts, id, definition, endpoint)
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
	if len(systemPromptServers) > 0 {
		entries := map[config.ID]mcpsysprompts.Entry{}
		for _, id := range systemPromptServers {
			if entry, ok := systemPrompts.Load(id, definitions[id]); ok && !entry.Fetched.IsZero() {
				entries[id] = entry
			}
		}
		snapshot = mcpsysprompts.With(snapshot, entries)
	}
	delivered := mcpinstructions.Delivered(snapshot)
	for id, endpoint := range endpoints {
		endpoint.SetInstructionsDelivered(delivered[id])
	}
	return snapshot
}

// fetchSkills fetches the skills of server id through endpoint unless a fetch of its
// definition runs already, records the outcome, and tells f.fetched, for resource leases to take
// the skills; the channel closes when it ends, and started is false for a fetch that ran
// already.
func (f *Fetcher) fetchSkills(
	life context.Context,
	store mcpskills.Store,
	id config.ID,
	definition config.MCPServer,
	endpoint *mcpruntime.Endpoint,
) (done <-chan struct{}, started bool) {
	return f.skillFetches.start(config.Digest([]any{id, definition}), func() {
		ctx, cancel := context.WithTimeout(life, mcpSkillsTimeout)
		defer cancel()
		client, closeClient := mcpclient.HTTPClient(endpoint)
		skills, err := mcpskills.Fetch(ctx, client, mcpclient.URL)
		closeClient()
		if life.Err() != nil {
			// The launch ended; its endpoint's failure says nothing about the server.
			return
		}
		needsLogin, err := fetchFailure(ctx, id, definition, endpoint, err)
		if _, saveErr := store.Save(id, definition, skills, err, needsLogin, time.Now()); saveErr == nil {
			f.fetched()
		}
	})
}

// fetchInstructions is fetchSkills for the instructions of server id.
func (f *Fetcher) fetchInstructions(
	life context.Context,
	store mcpinstructions.Store,
	id config.ID,
	definition config.MCPServer,
	endpoint *mcpruntime.Endpoint,
) (done <-chan struct{}, started bool) {
	return f.instructionFetches.start(config.Digest([]any{id, definition}), func() {
		ctx, cancel := context.WithTimeout(life, mcpSkillsTimeout)
		defer cancel()
		client, closeClient := mcpclient.HTTPClient(endpoint)
		text, err := mcpinstructions.Fetch(ctx, client, mcpclient.URL)
		closeClient()
		if life.Err() != nil {
			return
		}
		needsLogin, err := fetchFailure(ctx, id, definition, endpoint, err)
		previous, _ := store.Load(id, definition)
		saved, saveErr := store.Save(id, definition, text, err, needsLogin, time.Now())
		// Only changed instructions need leases to take them.
		if saveErr == nil && (saved.Instructions != previous.Instructions || saved.Error != previous.Error) {
			f.fetched()
		}
	})
}

// fetchSystemPrompts is fetchSkills for the system prompt edits of server id.
func (f *Fetcher) fetchSystemPrompts(
	life context.Context,
	store mcpsysprompts.Store,
	id config.ID,
	definition config.MCPServer,
	endpoint *mcpruntime.Endpoint,
) (done <-chan struct{}, started bool) {
	return f.systemPromptFetches.start(config.Digest([]any{id, definition}), func() {
		ctx, cancel := context.WithTimeout(life, mcpSkillsTimeout)
		defer cancel()
		client, closeClient := mcpclient.HTTPClient(endpoint)
		edits, err := mcpsysprompts.Fetch(ctx, client, mcpclient.URL)
		closeClient()
		if life.Err() != nil {
			return
		}
		needsLogin, err := fetchFailure(ctx, id, definition, endpoint, err)
		previous, _ := store.Load(id, definition)
		saved, saveErr := store.Save(id, definition, edits, err, needsLogin, time.Now())
		if saveErr == nil && (!reflect.DeepEqual(saved.Edits, previous.Edits) || saved.Error != previous.Error) {
			f.fetched()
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
	if failure := mcpclient.Failure(ctx, id, definition, endpoint, err); errors.As(failure, &rpc) {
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
