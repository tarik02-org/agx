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

// syncSystemPrompts gives the MCP servers with system_prompts: true that a launch selects the
// default prompts of its harness, in the background and under the daemon's life: it captures the
// launch's own (for model, "" for the one it names) when the cache has none, so agx hub can
// preview edits against it even when no edit needs it, then pushes each cached prompt of the
// harness that a server has not taken yet. Only harnesses agx can capture take part.
func (s *Server) syncSystemPrompts(
	snapshot *config.Snapshot,
	endpoints map[config.ID]*mcpruntime.Endpoint,
	adapter adapters.Launcher,
	l adapters.Launch,
	model string,
) {
	servers := map[config.ID]*mcpruntime.Endpoint{}
	for _, id := range snapshot.MCPSystemPromptServers() {
		if endpoint := endpoints[id]; endpoint != nil {
			servers[id] = endpoint
		}
	}
	defaulter, ok := adapter.(adapters.PromptDefaulter)
	if len(servers) == 0 || !ok {
		return
	}
	d := defaulter.PromptDefaults(l, model)
	if d.Capture == nil {
		return
	}
	cache := s.paths.Cache
	go func() {
		ctx := s.ctx
		_, _, _ = s.prompts.Do(
			"capture\x00"+config.Digest([]any{d.Builtin, d.Model, d.Context, d.Run}),
			func() (any, error) {
				_, _, err := adapters.ReadDefault(ctx, cache, d, false)
				return nil, err
			},
		)
		store := promptcapture.NewStore(cache)
		for _, c := range store.List(d.Builtin) {
			for id, endpoint := range servers {
				server := serverDigest(id, snapshot.Config.MCP[id])
				if containsString(c.Pushed, server) {
					continue
				}
				_, _, _ = s.prompts.Do("push\x00"+config.Digest([]any{c.Key, server}), func() (any, error) {
					if latest, ok := store.Load(c.Key, 0); ok && containsString(latest.Pushed, server) {
						return nil, nil
					}
					pushCtx, cancel := context.WithTimeout(ctx, pushTimeout)
					defer cancel()
					client, closeClient := mcpclient.HTTPClient(endpoint)
					defer closeClient()
					if err := mcpsysprompts.Push(pushCtx, client, mcpclient.URL, c); err != nil {
						if ctx.Err() == nil {
							slog.Warn("cannot push a captured system prompt",
								"server", id, "harness", c.Harness, "error", err)
						}
						return nil, err
					}
					return nil, store.MarkPushed(c.Key, server)
				})
			}
		}
	}()
}

// serverDigest names an MCP server definition in the record of the servers that took a
// captured prompt, without its position in the configuration.
func serverDigest(id config.ID, definition config.MCPServer) string {
	definition.Source = config.Source{}
	return config.Digest([]any{id, definition})[:32]
}

func containsString(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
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
		settings  map[string]any
		endpoints map[config.ID]*mcpruntime.Endpoint
		harness   string
		thread    bool
		id        string
	)
	if l != nil {
		snapshot, target, settings, endpoints, harness = l.snapshot, l.target, l.settings, l.endpoints, l.view.Harness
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
	launch := adapters.Launch{Snapshot: snapshot, Cache: s.paths.Cache, ID: id, Target: target, Settings: settings}
	plan, collected, err := adapters.ThreadBasePlan(ctx, adapter, launch, req.Msg.Model)
	if err != nil {
		return nil, rpcError(connect.CodeFailedPrecondition, err.Error())
	}
	s.syncSystemPrompts(snapshot, endpoints, adapter, launch, req.Msg.Model)
	return connect.NewResponse(&v1.PlanThreadSystemPromptResponse{
		Append:   plan.Append,
		Replace:  plan.Replace,
		Replaced: plan.Replaced,
		Warnings: collected.Warnings,
	}), nil
}
