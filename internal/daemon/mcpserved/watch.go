package mcpserved

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/mcpsysprompts"
)

const (
	// Settle gathers the notifications of one change, which a server may send several
	// of, into one fetch.
	Settle = 250 * time.Millisecond
	// mcpSkillsRetry is the first wait before opening a dropped or failed stream again; it doubles
	// up to mcpSkillsFresh while the stream keeps failing.
	mcpSkillsRetry = time.Second
)

// watches holds a notification stream open per server definition serving skills that a running
// launch materializes, as skillDefinition keys it, so a server sending context is followed in
// each context launches use it in, and its skills are fetched again as they change.
type watches struct {
	mu      sync.Mutex
	running map[string]context.CancelFunc
}

// skillWatch is a server definition a launch uses, as skillDefinition keys it, and that launch's
// endpoint and life, together with which served content launches read from it.
type skillWatch struct {
	id            config.ID
	definition    config.MCPServer
	endpoint      *mcpruntime.Endpoint
	life          context.Context
	skills        bool
	instructions  bool
	systemPrompts bool
}

// targets lists, by the key their fetches use, the server definitions serving skills or
// instructions that running launches use, each with an endpoint of one of those launches.
func (f *Fetcher) targets() map[string]skillWatch {
	targets := map[string]skillWatch{}
	add := func(use Use, id config.ID, skills, instructions, systemPrompts bool) {
		endpoint := use.Endpoints[id]
		if endpoint == nil {
			return
		}
		definition := skillDefinition(use.Snapshot, id, endpoint)
		key := config.Digest([]any{id, definition})
		target := targets[key]
		target.id = id
		target.definition = definition
		target.endpoint = endpoint
		target.life = use.Life
		target.skills = target.skills || skills
		target.instructions = target.instructions || instructions
		target.systemPrompts = target.systemPrompts || systemPrompts
		targets[key] = target
	}
	for _, use := range f.uses() {
		for _, id := range use.Snapshot.MCPSkillServers() {
			add(use, id, true, false, false)
		}
		for _, id := range use.Snapshot.MCPInstructionsServers() {
			add(use, id, false, true, false)
		}
		for _, id := range use.Snapshot.MCPSystemPromptServers() {
			add(use, id, false, false, true)
		}
	}
	return targets
}

// Sync opens a watch for each server definition launches newly use and stops those
// no launch uses any more.
func (f *Fetcher) Sync() {
	targets := f.targets()
	f.watches.mu.Lock()
	defer f.watches.mu.Unlock()
	for key, cancel := range f.watches.running {
		if _, ok := targets[key]; !ok {
			cancel()
			delete(f.watches.running, key)
		}
	}
	for key, target := range targets {
		if _, ok := f.watches.running[key]; ok {
			continue
		}
		if f.watches.running == nil {
			f.watches.running = map[string]context.CancelFunc{}
		}
		ctx, cancel := context.WithCancel(f.ctx)
		f.watches.running[key] = cancel
		go f.watch(ctx, key, target.id, target.definition)
	}
}

// Stop ends every watch, for a stopping daemon whose successor watches instead.
func (f *Fetcher) Stop() {
	f.watches.mu.Lock()
	defer f.watches.mu.Unlock()
	for key, cancel := range f.watches.running {
		cancel()
		delete(f.watches.running, key)
	}
}

// watch follows server id's notifications through the endpoint of a launch using it,
// and fetches its skills again a moment after a change, and after a dropped stream opens again,
// since changes meanwhile went unnoticed. A stream that ends with its launch moves to another
// launch's endpoint at once; one that fails is retried with backoff, and one that needs a login
// or that the server does not offer only as often as skills go stale.
func (f *Fetcher) watch(ctx context.Context, key string, id config.ID, definition config.MCPServer) {
	store := mcpskills.NewStore(f.cache)
	instructions := mcpinstructions.NewStore(f.cache)
	systemPrompts := mcpsysprompts.NewStore(f.cache)
	var mu sync.Mutex
	var settle *time.Timer
	defer func() {
		mu.Lock()
		if settle != nil {
			settle.Stop()
		}
		mu.Unlock()
	}()
	refetch := func() {
		target, ok := f.targets()[key]
		if !ok || ctx.Err() != nil {
			return
		}
		// A server announces no change of its instructions, but a hub's tend to change with its
		// skills or resources, which list_changed reports.
		if target.instructions {
			go func() {
				for {
					done, started := f.fetchInstructions(target.life, instructions, id, definition, target.endpoint)
					<-done
					if started {
						return
					}
				}
			}()
		}
		if target.systemPrompts {
			go func() {
				for {
					done, started := f.fetchSystemPrompts(target.life, systemPrompts, id, definition, target.endpoint)
					<-done
					if started {
						return
					}
				}
			}()
		}
		if !target.skills {
			return
		}
		// A fetch already running may have read the skills before the change.
		for {
			done, started := f.fetchSkills(target.life, store, id, definition, target.endpoint)
			<-done
			if started {
				return
			}
		}
	}
	changed := func() {
		mu.Lock()
		defer mu.Unlock()
		if settle != nil {
			settle.Stop()
		}
		settle = time.AfterFunc(Settle, refetch)
	}
	retry := mcpSkillsRetry
	streamed := false
	for ctx.Err() == nil {
		target, ok := f.targets()[key]
		if !ok {
			return
		}
		opened := false
		client, closeClient := mcpclient.HTTPClient(target.endpoint)
		err := mcpskills.Listener{
			Opened: func() {
				opened = true
				if streamed {
					changed()
				}
				streamed = true
			},
			Changed:            changed,
			AllowWithoutSkills: target.instructions || target.systemPrompts,
		}.Listen(ctx, client, mcpclient.URL)
		closeClient()
		wait := retry
		var refused mcpskills.HTTPError
		state, _ := target.endpoint.State()
		switch {
		case ctx.Err() != nil:
			return
		case target.life.Err() != nil:
			// The launch ended and closed its endpoint; another launch's endpoint takes over once the
			// launch is no longer listed.
			wait = Settle
		case opened:
			retry = mcpSkillsRetry
			wait = retry
		case state == "needs_auth",
			errors.As(err, &refused) && (refused.Status == http.StatusUnauthorized || refused.Status == http.StatusForbidden),
			errors.Is(err, mcpskills.ErrNotServed),
			errors.Is(err, mcpskills.ErrNoStream):
			wait = mcpSkillsFresh
		default:
			retry = min(retry*2, mcpSkillsFresh)
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
