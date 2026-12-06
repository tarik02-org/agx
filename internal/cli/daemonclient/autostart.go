package daemonclient

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	"github.com/gofrs/flock"
	"golang.org/x/mod/semver"
	"google.golang.org/protobuf/types/known/durationpb"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/cli/ui"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
)

const (
	// StartupTimeout bounds how long a starting daemon may take to answer.
	StartupTimeout = 10 * time.Second
	// probeTimeout bounds the check whether a discovered daemon still answers.
	probeTimeout = 2 * time.Second
)

// Autostart reports whether commands may start the daemon: AGX_NO_AUTOSTART overrides
// daemon.autostart, which defaults to true.
func Autostart(c *config.Config) bool {
	if c != nil && c.Daemon.Managed {
		return false
	}
	if value := os.Getenv("AGX_NO_AUTOSTART"); value != "" && value != "0" {
		return false
	}
	return c == nil || c.Daemon.Autostart == nil || *c.Daemon.Autostart
}

type daemonAction int

const (
	useDaemon daemonAction = iota
	startNewDaemon
	replaceDaemon
	// awaitNewDaemon waits until the daemon that looks stopping exited, and starts one then, or
	// until it answers: a daemon replacing a crashed one holds the startup lock before it replaces
	// the crashed one's discovery.
	awaitNewDaemon
)

// daemonState is what a command found about the running daemon before using it.
type daemonState struct {
	// discovery is the error ReadDiscovery returned.
	discovery error
	// reachable is whether the discovered daemon answered.
	reachable bool
	// slow is whether the discovered daemon took the connection but did not answer in time: it
	// runs, but its launches are unknown.
	slow bool
	// stopping is whether the discovered daemon shuts down: it refuses new work, or it already
	// closed its listener and still holds the startup lock.
	stopping bool
	// newer is whether this agx is ordered strictly after the discovered daemon's version.
	newer bool
}

// action replaces a running daemon only for a strictly newer client. Slow daemons keep
// their startup lock and are left running.
func (s daemonState) action() daemonAction {
	if s.discovery == nil && s.stopping {
		return awaitNewDaemon
	}
	if s.discovery != nil || !s.reachable && !s.slow {
		return startNewDaemon
	}
	if s.newer && !s.slow {
		return replaceDaemon
	}
	return useDaemon
}

// probeDaemon reads discovery and asks the daemon it names how it is.
func probeDaemon(ctx context.Context, paths platform.Paths) (control.Discovery, *Client, daemonState) {
	d, err := Discover(paths)
	state := daemonState{
		discovery: err,
		newer:     newerVersion(control.Version, d.Version),
	}
	if err != nil {
		return d, nil, state
	}
	c := Dial(d)
	probe, cancel := context.WithTimeout(ctx, probeTimeout)
	_, err = c.Runtime.GetRuntime(probe, connect.NewRequest(&v1.GetRuntimeRequest{ProbeOnly: true}))
	cancel()
	switch {
	case err == nil:
		state.reachable = true
	case connect.CodeOf(err) == connect.CodeDeadlineExceeded:
		state.slow = true
	default:
		var e *connect.Error
		state.stopping = errors.As(err, &e) && e.Meta().Get(control.StoppingHeader) != "" || Gone(err)
	}
	return d, c, state
}

// replaceRunning stops the daemon c reaches, which state found replaceable, and waits until it
// exited.
func replaceRunning(ctx context.Context, paths platform.Paths, c *Client) error {
	ui.Diagnose(ui.Info, "restarting daemon %s, which runs an older agx", c.Discovery.Version)
	// Another command replacing it at once may have stopped it already.
	if _, err := Stop(ctx, c, false, 0); err != nil && !Gone(err) {
		return fmt.Errorf("cannot replace daemon %s: %w", c.Discovery.Version, err)
	}
	return AwaitExit(ctx, paths, exitTimeout(0))
}

// Connect connects to a daemon this agx can use. When none answers and enabled is true, it
// starts one in the background, as agx daemon start does, and waits until it is ready.
func Connect(ctx context.Context, paths platform.Paths, enabled bool) (*Client, error) {
	if !enabled {
		return New(paths)
	}
	_, current, state := probeDaemon(ctx, paths)
	if bound := (*platform.BoundError)(nil); errors.As(state.discovery, &bound) {
		return nil, bound
	}
	if current != nil && current.Discovery.Managed {
		return current, nil
	}
	switch state.action() {
	case useDaemon:
		return current, nil
	case replaceDaemon:
		if err := replaceRunning(ctx, paths, current); err != nil {
			return nil, err
		}
	case awaitNewDaemon:
		next, err := awaitNext(ctx, paths)
		if err != nil || next != nil {
			return next, err
		}
		ui.Progress("Starting the daemon")
	case startNewDaemon:
		ui.Progress("Starting the daemon")
	}
	if _, err := Start(ctx, paths); err != nil {
		return nil, err
	}
	return New(paths)
}

// awaitNext waits until no daemon holds the startup lock, or one answers, which it returns.
func awaitNext(ctx context.Context, paths platform.Paths) (*Client, error) {
	ctx, cancel := context.WithTimeout(ctx, exitTimeout(0))
	defer cancel()
	for {
		_, c, state := probeDaemon(ctx, paths)
		if state.reachable || state.slow {
			return c, nil
		}
		held, err := lockHeld(paths)
		if err != nil || !held {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf(
				"previous daemon did not exit; inspect %s",
				filepath.Join(paths.Runtime, "daemon.log"),
			)
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// newerVersion uses semantic version ordering, then the commit count of nightlies,
// which live in build metadata and are therefore ignored by semver.Compare.
func newerVersion(a, b string) bool {
	a, b = "v"+strings.TrimPrefix(a, "v"), "v"+strings.TrimPrefix(b, "v")
	if !semver.IsValid(a) || !semver.IsValid(b) {
		return false
	}
	if order := semver.Compare(a, b); order != 0 {
		return order > 0
	}
	count := func(version string) int {
		parts := strings.Split(strings.TrimPrefix(semver.Build(version), "+"), ".")
		if len(parts) != 3 || parts[0] != "nightly" {
			return 0
		}
		value, _ := strconv.Atoi(parts[1])
		return value
	}
	return count(a) > count(b)
}

// maxDaemonLog is the size past which a starting daemon moves its log aside.
const maxDaemonLog = 1 << 20

// Start starts a detached daemon and waits until a daemon this agx can use answers.
// Concurrent starters each spawn one; the startup lock lets one serve, and the others connect to
// it.
func Start(ctx context.Context, paths platform.Paths) (string, error) {
	managed, err := ExternallyManaged(paths)
	if err != nil {
		return "", err
	}
	if managed {
		return "", ErrManaged
	}
	executable, err := daemonExecutable()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(paths.Runtime, 0o700); err != nil {
		return "", err
	}
	logPath := filepath.Join(paths.Runtime, "daemon.log")
	// The log only needs recent runs; keep one older generation instead of growing without bound.
	if info, err := os.Stat(logPath); err == nil && info.Size() > maxDaemonLog {
		_ = os.Rename(logPath, logPath+".old")
	}
	log, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	defer func() { _ = log.Close() }()
	child, err := platform.StartDetached(func() *exec.Cmd {
		// The daemon must outlive this command, so its process is not tied to the command's cancellation.
		child := exec.CommandContext(context.WithoutCancel(ctx), executable)
		// The daemon always runs under its own name, including test helpers.
		child.Args[0] = "agxd"
		// Keep the caller's derived paths, including state relocated by a --cache override.
		child.Env = append(os.Environ(), "AGX_CONFIG="+paths.Config, "AGX_CACHE="+paths.Cache, "AGX_STATE="+paths.State)
		// A daemon started from a launch must not hold that project directory open, nor write
		// into a harness's protocol streams.
		child.Dir = paths.Runtime
		child.Stdout = log
		child.Stderr = log
		return child
	})
	if err != nil {
		return "", err
	}
	exited := make(chan struct{})
	go func() {
		_ = child.Wait()
		close(exited)
	}()
	// The log names why the daemon did not come up, for a person; scripts learn only that no
	// daemon answers.
	failed := func(reason string) error {
		// The daemon's own diagnostics carry the agx: prefix this error is reported under again.
		if line := strings.TrimPrefix(lastLine(logPath), "agx: "); line != "" {
			return fmt.Errorf("daemon %s: %s; inspect %s", reason, line, logPath)
		}
		return fmt.Errorf("daemon %s; inspect %s", reason, logPath)
	}
	deadline := time.NewTimer(StartupTimeout)
	defer deadline.Stop()
	delay := 10 * time.Millisecond
	timer := time.NewTimer(0)
	defer timer.Stop()
	childExited := false
	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-deadline.C:
			return "", failed("startup timed out")
		case <-exited:
			childExited = true
			exited = nil
		case <-timer.C:
		}
		c, err := New(paths)
		if err == nil {
			probe, cancel := context.WithTimeout(ctx, time.Second)
			_, err = c.Runtime.GetRuntime(probe, connect.NewRequest(&v1.GetRuntimeRequest{ProbeOnly: true}))
			cancel()
			if err == nil {
				return logPath, nil
			}
		}
		// A child that lost the startup lock exits while the winner starts; only a free lock means
		// no daemon is coming.
		if childExited {
			held, err := lockHeld(paths)
			if err != nil {
				return "", err
			}
			if !held {
				return "", failed("startup failed")
			}
		}
		timer.Reset(delay)
		delay = min(delay*2, 100*time.Millisecond)
	}
}

// Stop asks the daemon to stop and returns how many active launches attach to the next
// one; force revokes their MCP access instead. A positive grace replaces how long the
// daemon lets requests in flight finish.
func Stop(ctx context.Context, c *Client, force bool, grace time.Duration) (int, error) {
	req := &v1.StopRequest{Force: force}
	if grace > 0 {
		req.Grace = durationpb.New(grace)
	}
	resp, err := c.Runtime.Stop(ctx, connect.NewRequest(req))
	if err != nil {
		return 0, err
	}
	return int(resp.Msg.KeptLaunches), nil
}

// exitTimeout bounds waiting for a stopping daemon to exit: it lets requests in flight finish
// for grace, or its default grace period, and then lets its MCP servers exit.
func exitTimeout(grace time.Duration) time.Duration {
	if grace <= 0 {
		grace = control.ShutdownGrace
	}
	return grace + StartupTimeout
}

// AwaitExit waits up to timeout until a stopping daemon released the startup lock, so a new one
// can take it.
func AwaitExit(ctx context.Context, paths platform.Paths, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		held, err := lockHeld(paths)
		if err != nil {
			return err
		}
		if !held {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("previous daemon did not exit; inspect %s", filepath.Join(paths.Runtime, "daemon.log"))
		case <-ticker.C:
		}
	}
}

// lockHeld reports whether a daemon holds the startup lock, running or still starting.
func lockHeld(paths platform.Paths) (bool, error) {
	lock := flock.New(filepath.Join(paths.Runtime, "daemon.lock"))
	// Shared, so that commands asking at once do not take each other for the daemon.
	ok, err := lock.TryRLock()
	if err != nil {
		return false, err
	}
	if ok {
		_ = lock.Unlock()
	}
	return !ok, nil
}

// lastLine returns the last non-empty line of the daemon log, which holds why startup failed.
func lastLine(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	// Only the tail matters; the log grows across daemon runs.
	if info, err := f.Stat(); err == nil && info.Size() > 4096 {
		_, _ = f.Seek(-4096, io.SeekEnd)
	}
	last := ""
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		if line := strings.TrimSpace(scanner.Text()); line != "" {
			last = line
		}
	}
	return last
}
