package daemon

import (
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/platform"
)

func active(state v1.Launch_State) bool {
	return state == v1.Launch_STATE_PREPARED || state == v1.Launch_STATE_RUNNING
}

// extend sets when the launch's lease runs out; s.mu must be held.
func (l *launch) extend(expires time.Time) {
	l.expires = expires
	l.view.ExpiresAt = timestamppb.New(expires)
}

// end must be called with s.mu held; endpoint and cache cleanup run outside it. A launch's
// thread launches end with it. A revocation is saved by the caller.
func (s *Server) end(l *launch, state v1.Launch_State) {
	if !active(l.view.State) {
		// Its wrapper attaches an expired launch again unless a revocation refuses that.
		if state == v1.Launch_STATE_REVOKED && l.view.State == v1.Launch_STATE_EXPIRED {
			l.view.State = state
			s.revoke(l.view.Id, time.Now())
			s.changed.notify()
			go s.release(l.view.Id, nil)
			for _, child := range s.children(l) {
				s.end(child, state)
			}
		}
		return
	}
	l.view.State = state
	l.ended = time.Now()
	l.cancel()
	s.changed.notify()
	if state == v1.Launch_STATE_REVOKED {
		s.revoke(l.view.Id, l.ended)
	}
	// A finished launch is the normal outcome; the others cut a running harness off.
	if state != v1.Launch_STATE_FINISHED && l.view.ParentLaunchId == "" {
		attrs := []any{"launch", shortID(l.view.Id), "harness", l.view.Harness, "state", savedEnd(state)}
		if state == v1.Launch_STATE_EXPIRED {
			attrs = append(attrs, "reason", expiryReason(l.wrapperPID, l.harnessPID, platform.Alive))
		}
		slog.Info("launch ended", attrs...)
	}
	s.clients.CloseLaunch(l.view.Id)
	if (state == v1.Launch_STATE_FINISHED || state == v1.Launch_STATE_REVOKED) && len(l.attachments) > 0 {
		go s.discardAttachments(l.view.Id)
	}
	if state == v1.Launch_STATE_EXPIRED {
		// Its wrapper may attach the launch again, and its harness still reads the launch files.
		go closeEndpoints(l.allEndpoints())
	} else {
		go s.release(l.view.Id, l.allEndpoints())
	}
	for _, child := range s.children(l) {
		s.end(child, state)
	}
}

// revoke refuses attaching a launch from now on; s.mu must be held.
func (s *Server) revoke(id string, at time.Time) {
	if s.revoked == nil {
		s.revoked = map[string]time.Time{}
	}
	s.revoked[id] = at
}

// children lists a launch's thread launches; s.mu must be held.
func (s *Server) children(l *launch) []*launch {
	children := []*launch{}
	for _, child := range s.launches {
		if child.view.ParentLaunchId == l.view.Id {
			children = append(children, child)
		}
	}
	return children
}

func (s *Server) release(id string, endpoints map[config.ID]*mcpruntime.Endpoint) {
	closeEndpoints(endpoints)
	_ = os.RemoveAll(filepath.Join(s.paths.Cache, "launches", id))
}

func closeEndpoints(endpoints map[config.ID]*mcpruntime.Endpoint) {
	var wg sync.WaitGroup
	for _, e := range endpoints {
		wg.Go(e.Close)
	}
	wg.Wait()
}

func (s *Server) expire() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for _, l := range s.launches {
		if active(l.view.State) && now.After(l.expires) {
			s.end(l, v1.Launch_STATE_EXPIRED)
		}
	}
	s.prune(now)
}

// stopLaunches refuses new launches from now on and returns the daemon's launches. A forced stop
// revokes them; otherwise their launch files stay for the next daemon.
func (s *Server) stopLaunches() []*launch {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopped = true
	launches := []*launch{}
	for _, l := range s.launches {
		if s.forced {
			s.end(l, v1.Launch_STATE_REVOKED)
		}
		launches = append(launches, l)
	}
	if s.forced {
		s.saveState()
	}
	slog.Info("daemon stopping", "launches", len(launches), "forced", s.forced)
	return launches
}

// closeLaunches ends the MCP sessions of launches, letting their servers exit; for a forced
// stop, it also removes their launch files.
func (s *Server) closeLaunches(launches []*launch) {
	s.mu.Lock()
	forced := s.forced
	s.mu.Unlock()
	var cleanup sync.WaitGroup
	for _, l := range launches {
		s.mu.Lock()
		endpoints := l.allEndpoints()
		s.mu.Unlock()
		// end releases asynchronously; wait here so shutdown does not leave cache dirs.
		if forced {
			cleanup.Go(func() { s.release(l.view.Id, endpoints) })
		} else {
			cleanup.Go(func() { closeEndpoints(endpoints) })
		}
	}
	cleanup.Wait()
}

// expiryReason says why a lease ran out, from whether the wrapper and harness processes its last
// renewal reported still run. A host that terminates the wrapper on Windows leaves an untied
// harness running; a live wrapper renewing too rarely means a stalled daemon or a sleeping host.
func expiryReason(wrapper, harness int, alive func(int) bool) string {
	switch {
	case harness == 0:
		return "no renewal"
	case !alive(harness) && wrapper != 0 && !alive(wrapper):
		return "wrapper and harness gone"
	case !alive(harness):
		return "harness gone"
	case wrapper == 0:
		return "harness still running"
	case !alive(wrapper):
		return "wrapper gone, harness still running"
	}
	return "renewals stopped, wrapper still running"
}

// savedEnd names how a launch ended, for the log.
func savedEnd(state v1.Launch_State) string {
	switch state {
	case v1.Launch_STATE_REVOKED:
		return "revoked"
	case v1.Launch_STATE_EXPIRED:
		return "expired"
	case v1.Launch_STATE_FINISHED:
		return "finished"
	case v1.Launch_STATE_UNSPECIFIED, v1.Launch_STATE_PREPARED, v1.Launch_STATE_RUNNING:
	}
	return "unknown"
}
