package daemon

import (
	"context"
	"log/slog"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpsysprompts"
	"github.com/tarik02-org/agx/internal/promptcapture"
)

// pushTimeout bounds pushing one captured prompt to one server.
const pushTimeout = 30 * time.Second

// pushCaptured sends the default prompts a launch captured to its MCP servers with
// system_prompts: true, through the launch's endpoints, in the background and at most once each.
// A failed push changes nothing for the launch.
func (s *Server) pushCaptured(
	life context.Context,
	snapshot *config.Snapshot,
	endpoints map[config.ID]*mcpruntime.Endpoint,
	captured []promptcapture.Captured,
) {
	if len(captured) == 0 {
		return
	}
	for _, id := range snapshot.MCPSystemPromptServers() {
		endpoint := endpoints[id]
		if endpoint == nil {
			continue
		}
		go func() {
			for _, c := range captured {
				ctx, cancel := context.WithTimeout(life, pushTimeout)
				client, closeClient := mcpclient.HTTPClient(endpoint)
				err := mcpsysprompts.Push(ctx, client, mcpclient.URL, c)
				closeClient()
				cancel()
				if err != nil && life.Err() == nil {
					slog.Warn("cannot push a captured system prompt", "server", id, "harness", c.Harness, "error", err)
				}
			}
		}()
	}
}

func (s *Server) PlanThreadSystemPrompt(
	ctx context.Context,
	req *connect.Request[v1.PlanThreadSystemPromptRequest],
) (*connect.Response[v1.PlanThreadSystemPromptResponse], error) {
	s.mu.Lock()
	l := s.launches[req.Msg.LaunchId]
	var (
		snapshot  *config.Snapshot
		target    adapters.Target
		endpoints map[config.ID]*mcpruntime.Endpoint
		harness   string
		life      context.Context
		thread    bool
		id        string
	)
	if l != nil {
		snapshot, target, endpoints, harness, life = l.snapshot, l.target, l.endpoints, l.view.Harness, l.ctx
		id = l.view.Id
		thread = l.view.ParentLaunchId != "" && active(l.view.State)
	}
	s.mu.Unlock()
	if l == nil {
		return nil, rpcError(connect.CodeNotFound, "unknown launch")
	}
	if !thread {
		return nil, rpcError(connect.CodeFailedPrecondition, "not an active thread launch")
	}
	c, err := s.reload()
	if err != nil {
		return nil, configError(err)
	}
	h, err := c.Harness(harness)
	if err != nil {
		return nil, rpcError(connect.CodeFailedPrecondition, err.Error())
	}
	adapter, ok := s.adapters.Launcher(h.Builtin)
	if !ok {
		return nil, rpcError(connect.CodeFailedPrecondition, "harness "+h.Builtin+" has no process launcher")
	}
	plan, collected, err := adapters.ThreadBasePlan(
		adapter,
		adapters.Launch{Snapshot: snapshot, Cache: s.paths.Cache, ID: id, Target: target, Settings: h.Settings},
		req.Msg.Model,
	)
	if err != nil {
		return nil, rpcError(connect.CodeFailedPrecondition, err.Error())
	}
	s.pushCaptured(life, snapshot, endpoints, collected.Captured)
	return connect.NewResponse(&v1.PlanThreadSystemPromptResponse{
		Append:   plan.Append,
		Replace:  plan.Replace,
		Replaced: plan.Replaced,
		Warnings: collected.Warnings,
	}), nil
}
