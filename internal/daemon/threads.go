package daemon

import (
	"context"
	"encoding/json"
	"path/filepath"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/securefs"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// threadParent is a launch whose harness process serves many threads, with what preparing one
// of its threads needs.
type threadParent struct {
	launch   *launch
	target   adapters.Target
	settings map[string]any
	config   *config.Config
	adapter  adapters.Launcher
	threads  adapters.Threads
}

func (s *Server) threadParent(id string) (threadParent, error) {
	c, err := s.reload()
	if err != nil {
		return threadParent{}, configError(err)
	}
	s.mu.Lock()
	l := s.launches[id]
	var target adapters.Target
	var settings map[string]any
	running := false
	if l != nil {
		running = active(l.view.State) && l.view.ParentLaunchId == ""
		target, settings = l.target, l.settings
	}
	s.mu.Unlock()
	if l == nil {
		return threadParent{}, rpcError(connect.CodeNotFound, "unknown launch")
	}
	if !running {
		return threadParent{}, rpcError(connect.CodeFailedPrecondition, "launch has ended or is a thread launch")
	}
	if l.view.Kind == v1.Launch_KIND_RESOURCES {
		return threadParent{}, rpcError(connect.CodeFailedPrecondition, "resource leases serve no native threads")
	}
	harness, err := c.Harness(l.view.Harness)
	if err != nil {
		return threadParent{}, rpcError(connect.CodeFailedPrecondition, err.Error())
	}
	adapter, ok := s.adapters.Launcher(harness.Builtin)
	if !ok {
		return threadParent{}, rpcError(
			connect.CodeFailedPrecondition,
			"harness "+harness.Builtin+" has no process launcher",
		)
	}
	threads, ok := adapter.(adapters.Threads)
	if !ok {
		return threadParent{}, rpcError(connect.CodeFailedPrecondition, harness.Builtin+" serves no threads")
	}
	return threadParent{
		launch:   l,
		target:   target,
		settings: settings,
		config:   c,
		adapter:  adapter,
		threads:  threads,
	}, nil
}

func (s *Server) ResolveThread(
	ctx context.Context,
	req *connect.Request[v1.ResolveThreadRequest],
) (*connect.Response[v1.ResolveThreadResponse], error) {
	if !filepath.IsAbs(req.Msg.Directory) {
		return nil, rpcError(connect.CodeInvalidArgument, "absolute directory required")
	}
	p, err := s.threadParent(req.Msg.ParentLaunchId)
	if err != nil {
		return nil, err
	}
	snapshot, err := s.resolve(p.config, req.Msg.Directory, p.launch.view.Harness)
	if err != nil {
		return nil, rpcError(connect.CodeFailedPrecondition, "directory cannot be resolved")
	}
	if req.Msg.SnapshotOnly {
		return connect.NewResponse(&v1.ResolveThreadResponse{Snapshot: resolveMessage(snapshot).Snapshot}), nil
	}
	// Without endpoints or a grant, the plan carries only what the directory selects.
	plan, err := adapters.BuildThread(
		ctx,
		p.adapter,
		p.threads,
		adapters.Launch{
			Snapshot: s.served.With(ctx, ctx, snapshot, nil, false),
			Cache:    s.paths.Cache,
			Target:   p.target,
		},
		"",
	)
	if err != nil {
		return nil, rpcError(connect.CodeFailedPrecondition, err.Error())
	}
	return connect.NewResponse(&v1.ResolveThreadResponse{
		Snapshot:        resolveMessage(snapshot).Snapshot,
		DisabledPlugins: plan.DisabledPlugins,
	}), nil
}

func (s *Server) PrepareThreadLaunch(
	ctx context.Context,
	req *connect.Request[v1.PrepareThreadLaunchRequest],
) (*connect.Response[v1.PrepareThreadLaunchResponse], error) {
	msg := req.Msg
	if msg.SnapshotId == "" || !filepath.IsAbs(msg.Directory) {
		return nil, rpcError(connect.CodeInvalidArgument, "snapshot_id and absolute directory required")
	}
	p, err := s.threadParent(msg.ParentLaunchId)
	if err != nil {
		return nil, err
	}
	snapshot, err := s.takeResolved(p.config, msg.Directory, p.launch.view.Harness, msg.SnapshotId)
	if err != nil {
		return nil, rpcError(connect.CodeFailedPrecondition, "directory cannot be resolved")
	}
	if snapshot.ID != msg.SnapshotId {
		return nil, rpcError(connect.CodeAborted, "snapshot changed; resolve again before forwarding credentials")
	}
	warnMissing(snapshot)
	inputs, err := launchInputs(snapshot, msg.EnvironmentInputs, nil)
	if err != nil {
		return nil, err
	}
	id, grant := securefs.Token(), securefs.Token()
	s.mu.Lock()
	parentCtx := p.launch.ctx
	s.mu.Unlock()
	launchCtx, cancel := context.WithCancel(parentCtx)
	endpoints, nativeEndpoints := s.endpoints(launchCtx, id, snapshot, inputs, snapshot.Directory)
	snapshot = s.served.With(ctx, launchCtx, snapshot, endpoints, true)
	discard := func() {
		cancel()
		s.release(id, endpoints)
	}
	plan, err := adapters.BuildThread(
		ctx,
		p.adapter,
		p.threads,
		adapters.Launch{
			Snapshot:  snapshot,
			Cache:     s.paths.Cache,
			ID:        id,
			Endpoints: nativeEndpoints,
			Target:    p.target,
			Settings:  p.settings,
		},
		grant,
	)
	if err != nil {
		discard()
		return nil, rpcError(connect.CodeFailedPrecondition, err.Error())
	}
	overrides, err := json.Marshal(plan.Config)
	if err != nil {
		discard()
		return nil, rpcError(connect.CodeInternal, "cannot encode thread configuration")
	}
	s.mu.Lock()
	view := &v1.Launch{
		Kind:           v1.Launch_KIND_PROCESS,
		Id:             id,
		SnapshotId:     snapshot.ID,
		Directory:      snapshot.Directory,
		Harness:        p.launch.view.Harness,
		Mode:           p.launch.view.Mode,
		State:          v1.Launch_STATE_PREPARED,
		ExpiresAt:      proto.Clone(p.launch.view.ExpiresAt).(*timestamppb.Timestamp),
		ParentLaunchId: p.launch.view.Id,
	}
	expires := p.launch.expires
	s.mu.Unlock()
	response := &v1.PrepareThreadLaunchResponse{
		Launch: proto.Clone(view).(*v1.Launch),
		Thread: &v1.ThreadPlan{
			ConfigJson:      string(overrides),
			Instructions:    plan.Instructions,
			DisabledPlugins: plan.DisabledPlugins,
			SystemPrompts:   sysprompt.ToProto(plan.SystemPrompts),
		},
		Warnings: plan.Warnings,
		Grant:    grant,
	}
	if err := s.addThreadLaunch(p.launch, &launch{
		view:      view,
		expires:   expires,
		grant:     verifier(grant),
		lifecycle: p.launch.lifecycle,
		ctx:       launchCtx,
		cancel:    cancel,
		endpoints: endpoints,
		snapshot:  snapshot,
		target:    p.target,
		settings:  p.settings,
		inputs:    inputs,
		created:   time.Now(),
		lease:     p.launch.lease,
	}); err != nil {
		discard()
		return nil, err
	}
	s.syncSystemPrompts(snapshot, endpoints, p.adapter, adapters.Launch{
		Snapshot: snapshot, Cache: s.paths.Cache, ID: id, Target: p.target, Settings: p.settings,
	}, "")
	return connect.NewResponse(response), nil
}

func (s *Server) addThreadLaunch(parent, l *launch) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.stopped:
		// The relay retries with the next daemon.
		return refusal()
	case !active(parent.view.State):
		return rpcError(connect.CodeFailedPrecondition, "launch has ended")
	case len(s.launches) >= 10000:
		return rpcError(
			connect.CodeResourceExhausted,
			"launch history full; retry after ended launches are pruned",
		)
	}
	s.launches[l.view.Id] = l
	s.changed.notify()
	return nil
}
