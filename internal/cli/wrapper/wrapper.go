// Package wrapper runs harnesses: it prepares a launch with the daemon, supervises the native
// process, and keeps the launch attached to whichever daemon serves it until the process exits.
package wrapper

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/adapters/claude"
	"github.com/tarik02-org/agx/internal/cli/daemonclient"
	"github.com/tarik02-org/agx/internal/cli/ui"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// wrapperPID holds, in a harness's environment, the PID of the agx wrapper that started it. agx
// started as that harness itself, through a shim or link that lookup did not skip, would wrap
// itself again without end, so it refuses instead.
const wrapperPID = "AGX_WRAPPER_PID"

// guardEnviron is environ with wrapperPID set to this process's PID.
func guardEnviron(environ []string) []string {
	out := make([]string, 0, len(environ)+1)
	for _, pair := range environ {
		if name, _, _ := strings.Cut(pair, "="); !strings.EqualFold(name, wrapperPID) {
			out = append(out, pair)
		}
	}
	return append(out, wrapperPID+"="+strconv.Itoa(os.Getpid()))
}

// environ is the caller's environment without the unset names and with the overrides. A name
// left in twice would leave the choice to the program, and one started in place of agx reads
// the caller's value first.
func environ(overrides map[string]string, unset []string) []string {
	key := func(name string) string {
		if runtime.GOOS == "windows" {
			return strings.ToUpper(name)
		}
		return name
	}
	removed := map[string]bool{}
	for _, name := range unset {
		removed[key(name)] = true
	}
	for name := range overrides {
		removed[key(name)] = true
	}
	out := []string{}
	for _, pair := range os.Environ() {
		// Windows keeps per-drive working directories in entries such as "=C:=C:\dir".
		name, _, _ := strings.Cut(pair, "=")
		if name != "" && removed[key(name)] {
			continue
		}
		out = append(out, pair)
	}
	for _, name := range slices.Sorted(maps.Keys(overrides)) {
		out = append(out, name+"="+overrides[name])
	}
	return guardEnviron(out)
}

// ExitError makes agx exit with Code, such as the status of a native process that failed.
type ExitError struct{ Code int }

func (e *ExitError) Error() string { return fmt.Sprintf("native process exited with %d", e.Code) }

// Definitions holds the definitions harness commands launch from. When configuration fails to
// load, Err records why and only the built-ins remain, so other commands keep working.
type Definitions struct {
	// Path is the root configuration they were loaded from.
	Path   string
	Config *config.Config
	Err    error
	// Bare says no configuration was read: Config holds the built-ins only.
	Bare bool
}

// LocalConfigError is why local configuration, which only the daemon reads, did not load.
type LocalConfigError struct{ Err error }

func (e *LocalConfigError) Error() string { return e.Err.Error() }

// Load reads the harness definitions of the configuration fragments under paths with local.
func Load(paths platform.Paths, builtins config.Builtins, local *config.Local) Definitions {
	// Harnesses come only from configuration fragments, so packages need not be installed.
	path := paths.Config
	c, err := config.Load(path, config.Options{Builtins: builtins, Local: local})
	if err != nil {
		return Definitions{Path: path, Config: config.Bare(builtins), Err: err}
	}
	return Definitions{Path: path, Config: c}
}

// Run launches harness name with native args. resumed is the ID of the session the launch
// resumes, when the launcher knows it, so its record names that session.
func Run(
	ctx context.Context,
	paths platform.Paths,
	registry adapters.Registry,
	harnesses Definitions,
	name string,
	args []string,
	resumed string,
) error {
	// A host that closes the wrapper's output must not kill it before it ends its launch.
	platform.SurviveBrokenPipes()
	if os.Getenv(wrapperPID) == strconv.Itoa(os.Getppid()) {
		return fmt.Errorf(
			"%s: the agx wrapper started agx again instead of the native harness (a shim or link to agx "+
				"is on PATH before it); configure the native executable's absolute path as harnesses.<name>.executable",
			name,
		)
	}
	if harnesses.Err != nil {
		var localErr *LocalConfigError
		if errors.As(harnesses.Err, &localErr) {
			return harnesses.Err
		}
		if _, builtin := registry.Adapter(name); !builtin {
			return fmt.Errorf("unknown harness %s (harness definitions unavailable: %w)", name, harnesses.Err)
		}
		ui.Diagnose(ui.Warn, "using built-in %s settings; configuration did not load: %v", name, harnesses.Err)
	}
	h, err := harnesses.Config.Harness(name)
	if err != nil {
		return err
	}
	if !h.Enabled {
		return fmt.Errorf("harness %s is disabled; remove enabled: false from harnesses.%s to launch it", name, name)
	}
	if adapter, ok := registry.ClientLauncher(h.Builtin); ok {
		return runClientHarness(ctx, paths, adapter, harnesses, h, args)
	}
	adapter, ok := registry.Launcher(h.Builtin)
	if !ok {
		return fmt.Errorf("harness %s has no native process launcher", h.Builtin)
	}
	cwd, err := os.Getwd()
	if err != nil {
		return err
	}
	// The caller's PATH decides which native executable runs, so per-directory shells such as
	// mise or Nix ones apply; a configured absolute path wins.
	executable, err := adapter.Executable(h.Executable)
	if err != nil {
		return err
	}
	mode := adapter.Classify(h, args)
	if mode == config.ModePassthrough && harnesses.Err != nil {
		cmd := exec.CommandContext(ctx, executable, args...)
		cmd.Env = guardEnviron(os.Environ())
		return passthrough(cmd)
	}
	if mode == config.ModePassthrough {
		client, err := daemonclient.Connect(ctx, paths, daemonclient.Autostart(harnesses.Config))
		if err != nil {
			return err
		}
		inputs := map[string]string{}
		for _, injection := range h.Injections() {
			if name := harnesses.Config.Variable(injection.Value); name != "" {
				if value, ok := os.LookupEnv(name); ok {
					inputs[name] = value
				}
			}
		}
		resolved, err := client.Config.ResolvePassthrough(
			ctx,
			connect.NewRequest(
				&v1.ResolvePassthroughRequest{Harness: name, NativeArguments: args, EnvironmentInputs: inputs},
			),
		)
		var harnessArgs []string
		var harnessEnv map[string]string
		if err == nil {
			harnessArgs, harnessEnv = resolved.Msg.Arguments, resolved.Msg.Environment
		}

		if err != nil {
			// Native commands agx does not manage, such as --help or login, still run as the
			// definition says, so its environment must resolve for them too.
			return fmt.Errorf("%w (%s applies its environment to every native command, --help included)", err, name)
		}
		cmd := exec.CommandContext(ctx, executable, append(harnessArgs, args...)...)
		cmd.Env = environ(harnessEnv, nil)
		return passthrough(cmd)
	}
	directory, nativeArgs, err := adapter.Directory(args, cwd)
	if err != nil {
		return err
	}
	assigned := ""
	if a, ok := adapter.(adapters.SessionAssigner); ok {
		assigned, nativeArgs = a.AssignSession(nativeArgs, newUUID())
	}
	// The daemon cannot tell a directory missing here from one it cannot resolve.
	if info, err := os.Stat(directory); err != nil {
		return ui.StatError("directory", directory, err)
	} else if !info.IsDir() {
		return fmt.Errorf("not a directory: %s", directory)
	}
	c, err := daemonclient.Connect(ctx, paths, daemonclient.Autostart(harnesses.Config))
	if err != nil {
		return err
	}
	resolved, err := c.Config.Resolve(
		ctx,
		connect.NewRequest(&v1.ResolveRequest{Directory: directory, Harness: name}),
	)
	if err != nil {
		return err
	}
	warnDiagnostics(resolved.Msg.Diagnostics)
	// The daemon reports a missing variable together with the configuration that needs it.
	inputs := map[string]string{}
	for _, name := range resolved.Msg.Snapshot.RequiredEnvironment {
		if value := os.Getenv(name); value != "" {
			inputs[name] = value
		}
	}
	// The harness inherits this environment, so the daemon reads its configuration from here;
	// an empty value tells the daemon the variable is unset.
	for _, name := range adapters.Forwarded(adapter) {
		inputs[name] = os.Getenv(name)
	}
	prepare := &v1.PrepareLaunchRequest{
		SnapshotId:        resolved.Msg.Snapshot.Id,
		Directory:         directory,
		Harness:           name,
		NativeArguments:   nativeArgs,
		EnvironmentInputs: inputs,
		Executable:        executable,
	}
	prepareLaunch := func() (*connect.Response[v1.PrepareLaunchResponse], error) {
		ctx, cancel := context.WithTimeout(ctx, daemonclient.LaunchTimeout)
		defer cancel()
		return c.Launches.PrepareLaunch(ctx, connect.NewRequest(prepare))
	}
	prepared, err := prepareLaunch()
	// A restarting daemon refuses new launches; the next one, which whoever stopped it starts,
	// takes the same request. Starting or replacing one here could race that start.
	deadline := time.Now().Add(daemonclient.RestartWait)
	for attempt := 0; stopping(err) && time.Now().Before(deadline); attempt++ {
		if err := pause(ctx, backoff(attempt)); err != nil {
			return err
		}
		next, dialErr := daemonclient.New(paths)
		if dialErr != nil {
			continue
		}
		c = next
		prepared, err = prepareLaunch()
	}
	if err != nil {
		return err
	}
	p := prepared.Msg
	for _, warning := range p.Warnings {
		ui.Diagnose(ui.Warn, "%s", warning)
	}
	cmd := exec.CommandContext(ctx, executable, p.Spawn.Arguments...)
	cmd.Dir = p.Spawn.Directory
	cmd.Env = environ(p.Spawn.EnvironmentOverrides, p.Spawn.UnsetEnvironment)
	environment := map[string]string{}
	for _, pair := range cmd.Env {
		key, value, _ := strings.Cut(pair, "=")
		if runtime.GOOS == "windows" {
			key = strings.ToUpper(key)
		}
		environment[key] = value
	}
	lookupSessionEnv := func(name string) string {
		if runtime.GOOS == "windows" {
			name = strings.ToUpper(name)
		}
		return environment[name]
	}
	var store string
	var storeErr error
	if sessions, ok := registry.SessionStore(h.Builtin); ok {
		store, storeErr = sessions.SessionRoot(cmd.Dir, lookupSessionEnv)
	}
	link := newLease(paths, c, &v1.AttachLaunchRequest{
		Launch:            p.Launch,
		Grant:             p.Spawn.EnvironmentOverrides[adapters.GrantEnvironment],
		LifecycleToken:    p.LifecycleToken,
		EnvironmentInputs: inputs,
		NativeArguments:   nativeArgs,
		Executable:        executable,
	}, daemonclient.Autostart(harnesses.Config))
	record := &v1.RecordLaunchRequest{
		Id:        p.Launch.Id,
		Harness:   name,
		Builtin:   h.Builtin,
		Store:     store,
		Directory: directory,
		StartedAt: timestamppb.Now(),
	}
	if resumed != "" {
		record.SessionIds = []string{resumed}
	}
	if assigned != "" {
		record.SessionIds, record.Exact = []string{assigned}, true
	}
	// A harness without a local session store, such as an ACP agent, leaves nothing to resume.
	recorded := storeErr == nil && store != ""
	switch {
	case storeErr != nil:
		ui.Diagnose(ui.Warn, "cannot locate the session store for resumption: %v", storeErr)
	case recorded:
		if err := link.record(ctx, record); err != nil {
			ui.Diagnose(ui.Warn, "cannot record the launch for resumption: %v", err)
		}
	}

	finished := make(chan struct{})
	var wg sync.WaitGroup
	start := func() {
		// The daemon's expiry turns into a monotonic deadline, which a wall clock jump leaves be.
		expires := time.Now().Add(time.Until(p.Launch.GetExpiresAt().AsTime()))
		// Failures are retried for as long as the harness runs: a daemon may recover, or another
		// one take the launch. One that keeps refusing to take it back is given up on.
		paused := false
		var refused refusals
		renew := func() (bool, bool) {
			response, err := link.renew(
				context.Background(),
				&v1.RenewLaunchRequest{
					LaunchId:   p.Launch.Id,
					HarnessPid: uint64(cmd.Process.Pid),
					WrapperPid: uint64(os.Getpid()),
				},
			)
			if err == nil {
				if next := response.GetExpiresAt(); next != nil {
					expires = time.Now().Add(time.Until(next.AsTime()))
				}
				if paused {
					ui.Diagnose(ui.Info, "MCP access is back.")
					paused = false
				}
				refused = refusals{}
				return true, true
			}
			switch code := connect.CodeOf(err); {
			case ended(err) == "revoked":
				ui.Diagnose(ui.Warn, "launch was revoked; MCP access is lost. Relaunch to reconnect.")
				return false, false
			case ended(err) == "finished":
				return false, false
			case code == connect.CodeInvalidArgument, code == connect.CodeUnauthenticated:
				ui.Diagnose(
					ui.Warn,
					"the daemon no longer holds this launch and refused to take it back: %v; MCP access is lost. "+
						"Relaunch to reconnect.",
					err,
				)
				return false, false
			case refused.exhausted(err, time.Now()):
				ui.Diagnose(
					ui.Warn,
					"the daemon has refused to take this launch back for %v: %v; MCP access is lost. Relaunch to reconnect.",
					attachRefusedWait,
					err,
				)
				return false, false
			case code == connect.CodeUnavailable && !stopping(err) && link.replaceCrashed(ctx):
				return false, true
			case time.Now().Before(expires):
				return false, true
			}
			if !paused {
				ui.Diagnose(ui.Warn, "no agx daemon serves this launch; MCP access is paused until one does: %v", err)
				paused = true
			}
			return false, true
		}
		wg.Go(func() {
			interval := time.Duration(p.RenewAfterSeconds) * time.Second
			if interval < time.Second {
				interval = time.Second
			}
			for failures := 0; ; {
				renewed, alive := renew()
				if !alive {
					return
				}
				wait := interval
				if renewed {
					failures = 0
				} else {
					wait = backoff(failures)
					failures++
				}
				// A daemon that replaced this one gets the launch at once.
				if !link.await(finished, wait) {
					return
				}
			}
		})
	}
	var connect streams
	initialize := claude.Initialize{
		Prompt: p.Spawn.InitializeSystemPrompt,
		Host:   sysprompt.FromProto(p.Spawn.HostSystemPrompts),
		Base:   p.Spawn.InitializeBaseSystemPrompt,
		Warn:   func(message string) { ui.Diagnose(ui.Warn, "%s", message) },
	}
	if initialize.Prompt != "" || len(initialize.Host) > 0 || initialize.Base != "" {
		connect = func(cmd *exec.Cmd) (func(), error) {
			input, err := cmd.StdinPipe()
			if err != nil {
				return nil, err
			}
			return func() {
				go func() {
					// The harness ends on its own when it stops reading; its input closing is all that matters.
					_ = claude.RelayInput(input, os.Stdin, initialize)
					_ = input.Close()
				}()
			}, nil
		}
	}
	threads, isThreads := adapter.(adapters.Threads)
	relayed := make(chan error, 1)
	var serverOutput *io.PipeWriter
	if isThreads && threads.ThreadServer(h, nativeArgs) {
		host := &threadHost{
			lease:   link,
			parent:  p.Launch.Id,
			harness: name,
			builtin: h.Builtin,
			store:   store,
		}
		connect = func(cmd *exec.Cmd) (func(), error) {
			input, err := cmd.StdinPipe()
			if err != nil {
				return nil, err
			}
			output, writer := io.Pipe()
			serverOutput = writer
			cmd.Stdout = writer
			// Output still held by the server's own children must not keep the wrapper waiting.
			cmd.WaitDelay = 5 * time.Second
			return func() {
				go func() {
					relayed <- threads.Relay(
						ctx,
						host,
						p.Spawn.Directory,
						adapters.Stream{In: os.Stdin, Out: os.Stdout},
						adapters.Stream{In: output, Out: input},
					)
				}()
			}, nil
		}
	}
	runErr := supervise(cmd, start, connect)
	finishedAt := timestamppb.Now()
	if serverOutput != nil {
		_ = serverOutput.Close()
		if cmd.Process != nil {
			if err := <-relayed; err != nil {
				ui.Diagnose(ui.Warn, "relaying the harness protocol: %v", err)
			}
		}
	}
	close(finished)
	wg.Wait()
	finish := &v1.FinishLaunchRequest{LaunchId: p.Launch.Id, Outcome: &v1.FinishLaunchRequest_ExitCode{ExitCode: 0}}
	var exit *ExitError
	if errors.As(runErr, &exit) {
		finish.Outcome = &v1.FinishLaunchRequest_ExitCode{ExitCode: int32(exit.Code)}
	} else if runErr != nil {
		finish.Outcome = &v1.FinishLaunchRequest_SpawnFailure{SpawnFailure: "native process could not start"}
	}
	record.FinishedAt = finishedAt
	if recorded {
		if err := link.record(context.Background(), record); err != nil {
			ui.Diagnose(ui.Warn, "cannot record the launch for resumption: %v", err)
		}
	}
	if err := link.call(func(c *daemonclient.Client) error {
		_, err := c.Launches.FinishLaunch(context.Background(), daemonclient.WithToken(finish, p.LifecycleToken))
		return err
	}); err != nil {
		ui.Diagnose(ui.Warn, "launch cleanup unavailable; lease expiry will release MCP resources")
	}
	return runErr
}

// streams connects the native process's standard streams before it starts and returns what
// runs once it has started; streams it leaves unset are the wrapper's own.
type streams func(cmd *exec.Cmd) (func(), error)

func supervise(cmd *exec.Cmd, started func(), connect streams) error {
	var connected func()
	if connect != nil {
		var err error
		if connected, err = connect(cmd); err != nil {
			return err
		}
	}
	if cmd.Stdin == nil {
		cmd.Stdin = os.Stdin
	}
	if cmd.Stdout == nil {
		cmd.Stdout = os.Stdout
	}
	cmd.Stderr = os.Stderr
	// The harness shares the terminal foreground process group for native job control.
	signals := make(chan os.Signal, 8)
	signal.Notify(signals, platform.Forwarded()...)
	defer signal.Stop(signals)
	untie, err := platform.StartTied(cmd)
	if untie == nil {
		return err
	}
	// The harness exited on its own by the time supervise returns; what it left keeps running.
	defer untie()
	if err != nil {
		ui.Diagnose(ui.Warn, "the native process would outlive agx if terminated: %v", err)
	}
	if connected != nil {
		connected()
	}
	if started != nil {
		started()
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	for {
		select {
		case sig := <-signals:
			if platform.TerminalDelivered(cmd.Process.Pid, sig) {
				continue
			}
			if err := cmd.Process.Signal(sig); err != nil && !errors.Is(err, os.ErrProcessDone) {
				ui.Diagnose(ui.Warn, "cannot forward %v to native process: %v", sig, err)
			}
		case err := <-done:
			state := cmd.ProcessState
			if state == nil {
				return err
			}
			// Wait also fails when its children hold the process's output open past WaitDelay,
			// or copying that output fails, after the process itself exited: its exit status
			// still decides the outcome, not a failure to start.
			var exit *exec.ExitError
			if err != nil && !errors.As(err, &exit) && !errors.Is(err, exec.ErrWaitDelay) {
				ui.Diagnose(ui.Warn, "native process output: %v", err)
			}
			if state.Success() {
				return nil
			}
			code := state.ExitCode()
			if code < 0 {
				if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
					code = 128 + int(status.Signal())
				} else {
					code = 1
				}
			}
			return &ExitError{Code: code}
		}
	}
}

// warnDiagnostics prints the daemon's warnings about a launch, such as packages it goes without.
func warnDiagnostics(diagnostics []*v1.Diagnostic) {
	for _, d := range diagnostics {
		if d.Severity == v1.Diagnostic_SEVERITY_WARNING {
			ui.Diagnose(ui.Warn, "%s", d.Summary)
		}
	}
}

// newUUID returns a random version 4 UUID.
func newUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// HandOff runs a harness definition through the agx a Windows shim records rather than the
// shim's own copy.
func HandOff(current, name string, args []string) error {
	cmd := exec.CommandContext(context.Background(), current, append([]string{name}, args...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr, cmd.Env = os.Stdin, os.Stdout, os.Stderr, os.Environ()
	return passthrough(cmd)
}
