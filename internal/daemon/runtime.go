package daemon

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/mcpruntime"
)

// runtime reports the last configuration load rather than reloading: commands probe the daemon
// with it before every launch, and a reload can take seconds where reading files is slow.
func (s *Server) runtime() *v1.RuntimeView {
	type server struct {
		launchID string
		id       config.ID
		endpoint *mcpruntime.Endpoint
	}
	s.mu.Lock()
	view := &v1.RuntimeView{DaemonInstanceId: s.discovery.InstanceID, Version: control.Version}
	if s.configErr != nil {
		view.Diagnostics = append(
			view.Diagnostics,
			diagnostic(
				"invalid_config",
				"Configuration reload failed; active launches retain their snapshots. Run agx config validate.",
			),
		)
	}
	servers := []server{}
	for _, l := range s.launches {
		view.Launches = append(view.Launches, proto.Clone(l.view).(*v1.Launch))
		if active(l.view.State) {
			for id, e := range l.allEndpoints() {
				servers = append(servers, server{launchID: l.view.Id, id: id, endpoint: e})
			}
		}
	}
	s.mu.Unlock()
	for _, c := range servers {
		state := v1.McpRuntime_STATE_CONNECTING
		current, problem := c.endpoint.State()
		switch current {
		case "ready":
			state = v1.McpRuntime_STATE_READY
		case "needs_auth":
			state = v1.McpRuntime_STATE_NEEDS_AUTH
		case "failed":
			state = v1.McpRuntime_STATE_FAILED
		}
		runtime := &v1.McpRuntime{LaunchId: c.launchID, McpId: string(c.id), State: state}
		if problem != "" {
			runtime.Diagnostics = append(runtime.Diagnostics, diagnostic("mcp_"+current, problem))
		}
		view.McpServers = append(view.McpServers, runtime)
	}
	sort.Slice(view.Launches, func(i, j int) bool { return view.Launches[i].Id < view.Launches[j].Id })
	sort.Slice(view.McpServers, func(i, j int) bool {
		a, b := view.McpServers[i], view.McpServers[j]
		return a.LaunchId+"/"+a.McpId < b.LaunchId+"/"+b.McpId
	})
	return view
}

func (s *Server) Validate(
	ctx context.Context,
	req *connect.Request[v1.ValidateRequest],
) (*connect.Response[v1.ValidateResponse], error) {
	_, err := s.reload()
	out := &v1.ValidateResponse{}
	if err != nil {
		out.Diagnostics = append(
			out.Diagnostics,
			diagnostic(
				"invalid_config",
				"Configuration is invalid; run agx config validate for local source diagnostics.",
			),
		)
	}
	return connect.NewResponse(out), nil
}

func (s *Server) Resolve(
	ctx context.Context,
	req *connect.Request[v1.ResolveRequest],
) (*connect.Response[v1.ResolveResponse], error) {
	c, err := s.reload()
	if err != nil {
		return nil, configError(err)
	}
	if req.Msg.Directory == "" || !filepath.IsAbs(req.Msg.Directory) {
		return nil, rpcError(connect.CodeInvalidArgument, "directory must be absolute")
	}
	if req.Msg.Harness != "" {
		if _, err := c.Harness(req.Msg.Harness); err != nil {
			return nil, rpcError(connect.CodeInvalidArgument, err.Error())
		}
	}
	snapshot, err := s.resolve(c, req.Msg.Directory, req.Msg.Harness)
	if err != nil {
		return nil, rpcError(
			connect.CodeFailedPrecondition,
			fmt.Sprintf("cannot resolve directory %s: %v", req.Msg.Directory, err),
		)
	}
	return connect.NewResponse(resolveMessage(snapshot)), nil
}

func (s *Server) GetRuntime(
	ctx context.Context,
	req *connect.Request[v1.GetRuntimeRequest],
) (*connect.Response[v1.GetRuntimeResponse], error) {
	if req.Msg.ProbeOnly {
		// A stopping daemon is no daemon to use; the caller waits for the next one.
		if s.drain.draining() {
			return nil, refusal()
		}
		return connect.NewResponse(&v1.GetRuntimeResponse{}), nil
	}
	return connect.NewResponse(&v1.GetRuntimeResponse{Runtime: s.runtime()}), nil
}

func (s *Server) WatchRuntime(
	ctx context.Context,
	req *connect.Request[v1.WatchRuntimeRequest],
	stream *connect.ServerStream[v1.WatchRuntimeResponse],
) error {
	previous := ""
	for {
		changed := s.changed.next()
		view := s.runtime()
		hash := config.Digest(view)
		if hash != previous {
			if err := stream.Send(&v1.WatchRuntimeResponse{Runtime: view}); err != nil {
				return err
			}
			previous = hash
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.drain.stopping.Done():
			return refusal()
		case <-changed:
		}
		// Changes come in bursts, such as a launch's MCP servers starting; one view covers them.
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.drain.stopping.Done():
			return refusal()
		case <-time.After(watchCoalesce):
		}
	}
}

// watchCoalesce is how long a runtime watch waits after a change for the ones following it.
const watchCoalesce = 250 * time.Millisecond

// warnMissing logs the missing packages a launch goes without, once per package.
func warnMissing(snapshot *config.Snapshot) {
	for _, warning := range snapshot.Config.MissingWarnings(snapshot.Missing) {
		fmt.Fprintf(os.Stderr, "agx daemon: warning: %s\n", warning)
	}
}

func resolveMessage(s *config.Snapshot) *v1.ResolveResponse {
	out := &v1.ResolveResponse{
		Snapshot: &v1.Snapshot{
			Id:                  s.ID,
			Directory:           s.Directory,
			Harness:             s.Harness,
			RequiredEnvironment: s.RequiredEnvironment,
		},
	}
	for _, warning := range s.Config.MissingWarnings(s.Missing) {
		out.Diagnostics = append(out.Diagnostics, &v1.Diagnostic{
			Severity: v1.Diagnostic_SEVERITY_WARNING,
			Code:     "package_not_installed",
			Summary:  warning,
		})
	}
	resource := func(r config.Resource) *v1.ResourceRef {
		out := &v1.ResourceRef{}
		switch r.Kind {
		case "skill":
			out.Resource = &v1.ResourceRef_SkillId{SkillId: string(r.ID)}
		case "instructions":
			out.Resource = &v1.ResourceRef_InstructionsId{InstructionsId: string(r.ID)}
		case "mcp":
			out.Resource = &v1.ResourceRef_McpId{McpId: string(r.ID)}
		case config.ResourceSystemPrompt:
			out.Resource = &v1.ResourceRef_SystemPromptId{SystemPromptId: string(r.ID)}
		}
		return out
	}
	for _, r := range s.Resources {
		out.Snapshot.Resources = append(out.Snapshot.Resources, resource(r))
	}
	for _, t := range s.Traces {
		trace := &v1.ResourceTrace{Resource: resource(t.Resource)}
		for _, step := range t.Steps {
			change := v1.ResolutionStep_CHANGE_ADD
			if step.Change == "remove" {
				change = v1.ResolutionStep_CHANGE_REMOVE
			}
			chain := []string{}
			for _, id := range step.BundleChain {
				chain = append(chain, string(id))
			}
			trace.Steps = append(
				trace.Steps,
				&v1.ResolutionStep{
					Change: change,
					Source: &v1.SourceLocation{
						Path:   step.Source.Path,
						Local:  step.Source.Local,
						Line:   uint32(step.Source.Line),
						Column: uint32(step.Source.Column),
					},
					ScopeDirectory: step.Directory,
					Harness:        step.Harness,
					BundleChain:    chain,
				},
			)
		}
		out.Traces = append(out.Traces, trace)
	}
	out.Settings = harnessSettings(s)
	return out
}
