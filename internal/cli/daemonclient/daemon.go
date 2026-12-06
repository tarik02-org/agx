package daemonclient

import (
	"context"
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/durationpb"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
)

// RestartWait bounds retrying new work while a daemon restarts: it drains for its grace period,
// exits, and the next one starts.
const RestartWait = 30 * time.Second

var ErrManaged = errors.New("daemon is externally managed; start it with its service manager")

// ExternallyManaged checks both the running daemon's ownership and root bootstrap policy.
// Checking at the spawn itself also covers recovery and explicit lifecycle commands.
func ExternallyManaged(paths platform.Paths) (bool, error) {
	if d, err := control.ReadDiscovery(paths); err == nil && d.Managed {
		return true, nil
	}
	root, err := config.ReadRoot(paths.Config, config.Builtins{})
	return root.Daemon.Managed, err
}

// AwaitManaged waits for a ready daemon other than previous, without spawning or waiting for a
// free startup lock: a supervisor may acquire that lock again before the client observes it.
func AwaitManaged(ctx context.Context, paths platform.Paths, previous string, timeout time.Duration) (*Client, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for {
		c, err := New(paths)
		if err == nil && c.Discovery.Managed && c.Discovery.InstanceID != previous {
			probe, stop := context.WithTimeout(ctx, probeTimeout)
			_, err = c.Runtime.GetRuntime(probe, connect.NewRequest(&v1.GetRuntimeRequest{ProbeOnly: true}))
			stop()
			if err == nil {
				return c, nil
			}
		}
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("external service manager did not provide a ready daemon: %w", ctx.Err())
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// Gone reports whether err says no daemon answers: none runs, or it just exited.
func Gone(err error) bool {
	var dial *net.OpError
	return errors.Is(err, control.ErrUnavailable) || errors.As(err, &dial) && dial.Op == "dial"
}

// Restarted is the daemon restart document.
type Restarted struct {
	// Stopped says whether a daemon was running and stopped.
	Stopped bool   `json:"stopped"`
	Started bool   `json:"started"`
	Version string `json:"version"`
	// KeptLaunches counts the active launches that attach to the new daemon.
	KeptLaunches int `json:"kept_launches"`
}

// Restart stops the running daemon, if any, of any version, waits until it exited, and
// starts one of this agx for the selected configuration. grace replaces the daemon's
// shutdown grace period when positive.
func Restart(
	ctx context.Context,
	paths platform.Paths,
	force bool,
	grace time.Duration,
) (Restarted, error) {
	result := Restarted{Version: control.Version}
	managed, err := ExternallyManaged(paths)
	if err != nil {
		return result, err
	}
	c, err := New(paths)
	if managed {
		if err != nil {
			return result, ErrManaged
		}
		request := &v1.StopRequest{Force: force, Restart: true}
		if grace > 0 {
			request.Grace = durationpb.New(grace)
		}
		response, err := c.Runtime.Stop(ctx, connect.NewRequest(request))
		if err != nil {
			return result, err
		}
		result.Stopped, result.KeptLaunches = true, int(response.Msg.KeptLaunches)
		next, err := AwaitManaged(ctx, paths, c.Discovery.InstanceID, exitTimeout(grace)+RestartWait)
		if err != nil {
			return result, err
		}
		result.Started, result.Version = true, next.Discovery.Version
		return result, nil
	}
	if err == nil {
		result.KeptLaunches, err = Stop(ctx, c, force, grace)
	}
	switch {
	case err == nil:
		result.Stopped = true

	case !Gone(err):
		return result, err
	}
	if result.Stopped {
		if err := AwaitExit(ctx, paths, exitTimeout(grace)); err != nil {
			return result, err
		}
	}
	if _, err := Start(ctx, paths); err != nil {
		return result, err
	}
	result.Started = true
	return result, nil
}

// EnsureRunning starts a daemon unless one this agx can use answers, replacing one of an older
// agx, and reports whether it started one, the daemon's log, and its version.
func EnsureRunning(ctx context.Context, paths platform.Paths) (started bool, logPath, version string, err error) {
	managed, err := ExternallyManaged(paths)
	if err != nil {
		return false, "", "", err
	}
	_, c, state := probeDaemon(ctx, paths)
	if bound := (*platform.BoundError)(nil); errors.As(state.discovery, &bound) {
		return false, "", "", bound
	}
	if managed {
		if !state.reachable {
			return false, "", "", ErrManaged
		}
		return false, filepath.Join(paths.Runtime, "daemon.log"), c.Discovery.Version, nil
	}
	switch state.action() {
	case useDaemon:
		return false, filepath.Join(paths.Runtime, "daemon.log"), c.Discovery.Version, nil
	case replaceDaemon:
		if err := replaceRunning(ctx, paths, c); err != nil {
			return false, "", "", err
		}
	case awaitNewDaemon:
		next, err := awaitNext(ctx, paths)
		if err != nil {
			return false, "", "", err
		}
		if next != nil {
			return false, filepath.Join(paths.Runtime, "daemon.log"), next.Discovery.Version, nil
		}
	case startNewDaemon:
	}
	logPath, err = Start(ctx, paths)
	if err != nil {
		return false, "", "", err
	}
	return true, logPath, control.Version, nil
}

// Crashed reports whether daemon instance is gone without having stopped: no daemon holds the
// startup lock, and discovery still names instance. A stopping daemon removes discovery before it
// releases the lock, and a starting one takes the lock before it writes discovery, so discovery
// read after the lock was found free names instance only when instance did not stop, and no
// daemon replaced it.
func Crashed(paths platform.Paths, instance string) bool {
	if held, err := lockHeld(paths); err != nil || held {
		return false
	}
	d, err := control.ReadDiscovery(paths)
	if err != nil {
		return false
	}
	return d.InstanceID == instance
}
