package daemon

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills"
)

const (
	// mcpSkillsSettle gathers the notifications of one change, which a server may send several
	// of, into one fetch.
	mcpSkillsSettle = 250 * time.Millisecond
	// mcpSkillsRetry is the first wait before opening a dropped or failed stream again; it doubles
	// up to mcpSkillsFresh while the stream keeps failing.
	mcpSkillsRetry = time.Second
)

// skillWatches holds a notification stream open per server definition serving skills that a
// running launch materializes, as skillDefinition keys it, so a server sending context is
// followed in each context launches use it in, and its skills are fetched again as they change.
type skillWatches struct {
	mu      sync.Mutex
	running map[string]context.CancelFunc
}

// skillWatch is a server definition a launch uses, as skillDefinition keys it, and that launch's
// endpoint and life, together with which served content launches read from it.
type skillWatch struct {
	id           config.ID
	definition   config.MCPServer
	endpoint     *mcpruntime.Endpoint
	life         context.Context
	skills       bool
	instructions bool
}

// skillWatchTargets lists, by the key their fetches use, the server definitions serving skills or
// instructions that running launches use, each with an endpoint of one of those launches.
func (s *Server) skillWatchTargets() map[string]skillWatch {
	targets := map[string]skillWatch{}
	s.mu.Lock()
	defer s.mu.Unlock()
	add := func(l *launch, id config.ID, skills, instructions bool) {
		endpoint := l.endpoints[id]
		if endpoint == nil {
			return
		}
		definition := skillDefinition(l.snapshot, id, endpoint)
		key := config.Digest([]any{id, definition})
		target := targets[key]
		target.id = id
		target.definition = definition
		target.endpoint = endpoint
		target.life = l.ctx
		target.skills = target.skills || skills
		target.instructions = target.instructions || instructions
		targets[key] = target
	}
	for _, l := range s.launches {
		if !active(l.view.State) || l.snapshot == nil {
			continue
		}
		for _, id := range l.snapshot.MCPSkillServers() {
			add(l, id, true, false)
		}
		for _, id := range l.snapshot.MCPInstructionsServers() {
			add(l, id, false, true)
		}
	}
	return targets
}

// syncSkillWatches opens a watch for each server definition launches newly use and stops those
// no launch uses any more.
func (s *Server) syncSkillWatches() {
	targets := s.skillWatchTargets()
	s.skillWatches.mu.Lock()
	defer s.skillWatches.mu.Unlock()
	for key, cancel := range s.skillWatches.running {
		if _, ok := targets[key]; !ok {
			cancel()
			delete(s.skillWatches.running, key)
		}
	}
	for key, target := range targets {
		if _, ok := s.skillWatches.running[key]; ok {
			continue
		}
		if s.skillWatches.running == nil {
			s.skillWatches.running = map[string]context.CancelFunc{}
		}
		ctx, cancel := context.WithCancel(s.ctx)
		s.skillWatches.running[key] = cancel
		go s.watchMCPSkills(ctx, key, target.id, target.definition)
	}
}

// stopSkillWatches ends every watch, for a stopping daemon whose successor watches instead.
func (s *Server) stopSkillWatches() {
	s.skillWatches.mu.Lock()
	defer s.skillWatches.mu.Unlock()
	for key, cancel := range s.skillWatches.running {
		cancel()
		delete(s.skillWatches.running, key)
	}
}

// watchMCPSkills follows server id's notifications through the endpoint of a launch using it,
// and fetches its skills again a moment after a change, and after a dropped stream opens again,
// since changes meanwhile went unnoticed. A stream that ends with its launch moves to another
// launch's endpoint at once; one that fails is retried with backoff, and one that needs a login
// or that the server does not offer only as often as skills go stale.
func (s *Server) watchMCPSkills(ctx context.Context, key string, id config.ID, definition config.MCPServer) {
	store := mcpskills.NewStore(s.paths.Cache)
	instructions := mcpinstructions.NewStore(s.paths.Cache)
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
		target, ok := s.skillWatchTargets()[key]
		if !ok || ctx.Err() != nil {
			return
		}
		// A server announces no change of its instructions, but a hub's tend to change with its
		// skills or resources, which list_changed reports.
		if target.instructions {
			go func() {
				for {
					done, started := s.fetchMCPInstructions(target.life, instructions, id, definition, target.endpoint)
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
			done, started := s.fetchMCPSkills(target.life, store, id, definition, target.endpoint)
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
		settle = time.AfterFunc(mcpSkillsSettle, refetch)
	}
	retry := mcpSkillsRetry
	streamed := false
	for ctx.Err() == nil {
		target, ok := s.skillWatchTargets()[key]
		if !ok {
			return
		}
		opened := false
		client, closeClient := handlerClient(target.endpoint)
		err := mcpskills.Listener{
			Opened: func() {
				opened = true
				if streamed {
					changed()
				}
				streamed = true
			},
			Changed:            changed,
			AllowWithoutSkills: target.instructions,
		}.Listen(ctx, client, handlerURL)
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
			wait = mcpSkillsSettle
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
