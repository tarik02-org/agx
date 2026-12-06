package cli

import (
	"fmt"
	"path/filepath"
	"time"

	"connectrpc.com/connect"
	"github.com/spf13/cobra"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/cli/daemonclient"
	"github.com/tarik02-org/agx/internal/cli/ui"
	"github.com/tarik02-org/agx/internal/control"
)

func daemonCommand(a *app) *cobra.Command {
	command := &cobra.Command{Use: "daemon", Short: "Manage the background daemon", GroupID: "runtime"}
	start := &cobra.Command{
		Use:   "start",
		Short: "Start the daemon in the background",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			started, logPath, version, err := daemonclient.EnsureRunning(cmd.Context(), a.paths)
			if err != nil {
				return err
			}
			return printDaemonStarted(started, logPath, version)
		},
	}
	command.AddCommand(start)
	recoverInstance := ""
	connectCommand := &cobra.Command{
		Use:   "connect",
		Short: "Locate the authenticated daemon for a configuration consumer",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if recoverInstance == "" {
				if _, err := a.client(cmd.Context()); err != nil {
					return err
				}
			} else {
				if daemonclient.Crashed(a.paths, recoverInstance) {
					managed, err := daemonclient.ExternallyManaged(a.paths)
					if err != nil {
						return err
					}
					if managed {
						_, err = daemonclient.AwaitManaged(
							cmd.Context(),
							a.paths,
							recoverInstance,
							daemonclient.RestartWait,
						)
					} else {
						_, err = daemonclient.Start(cmd.Context(), a.paths)
					}
					if err != nil {
						return err
					}
				}
				if _, err := control.ReadDiscovery(a.paths); err != nil {
					return err
				}
			}
			path, err := filepath.Abs(filepath.Join(a.paths.Runtime, "daemon.json"))
			if err != nil {
				return err
			}
			document := struct {
				Discovery string `json:"discovery"`
			}{path}
			return emit(document, func() error { _, err := fmt.Fprintln(ui.Stdout, path); return err })
		},
	}
	connectCommand.Flags().
		StringVar(&recoverInstance, "recover-instance", "", "Replace this daemon instance only if it crashed")
	command.AddCommand(connectCommand)
	status := &cobra.Command{
		Use:   "status",
		Short: "Show daemon version and launch count",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			// A daemon of another build, such as one started before agx was upgraded, still reports.
			c, err := daemonclient.New(a.paths)
			var view *connect.Response[v1.GetRuntimeResponse]
			if err == nil {
				view, err = c.Runtime.GetRuntime(cmd.Context(), connect.NewRequest(&v1.GetRuntimeRequest{}))
			}
			// Without a daemon, the document's data is null.
			if daemonclient.Gone(err) {
				return emit(nil, done("Daemon is not running."))
			}
			if err != nil {
				return err
			}
			return emit(view.Msg.Runtime, func() error { return printDaemonStatus(view.Msg.Runtime) })
		},
	}
	command.AddCommand(status)
	force := false
	var grace time.Duration
	stop := &cobra.Command{
		Use:   "stop",
		Short: "Stop the daemon",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := daemonclient.New(a.paths)
			kept := 0
			if err == nil {
				kept, err = daemonclient.Stop(cmd.Context(), c, force, grace)
			}
			type stopped struct {
				Running      bool `json:"running"`
				KeptLaunches int  `json:"kept_launches"`
			}
			// Stopping a daemon that is not there leaves the state asked for.
			if daemonclient.Gone(err) {
				return emit(stopped{}, done("Daemon is not running."))
			}
			if err != nil {
				return err
			}
			message := "Daemon stopping."
			switch {
			case kept == 1:
				message = "Daemon stopping; its active launch attaches to the next daemon."
			case kept > 1:
				message = fmt.Sprintf("Daemon stopping; its %d active launches attach to the next daemon.", kept)
			}
			return emit(stopped{Running: true, KeptLaunches: kept}, done(message))
		},
	}
	restart := &cobra.Command{
		Use:   "restart",
		Short: "Restart the daemon, through its service manager when externally managed",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			result, err := daemonclient.Restart(cmd.Context(), a.paths, force, grace)
			if err != nil {
				return err
			}
			message := "Daemon started"
			if result.Stopped {
				message = "Daemon restarted"
			}
			switch {
			case result.KeptLaunches == 1:
				message += "; 1 active launch attaches to it."
			case result.KeptLaunches > 1:
				message += fmt.Sprintf("; %d active launches attach to it.", result.KeptLaunches)
			default:
				message += "."
			}
			return emit(result, done(message))
		},
	}
	for _, sub := range []*cobra.Command{stop, restart} {
		sub.Flags().BoolVar(
			&force,
			"force",
			false,
			"revoke the MCP access of active launches instead of keeping them for the next daemon",
		)
		sub.Flags().DurationVar(
			&grace,
			"timeout",
			0,
			"how long requests in flight may finish (default 10s)",
		)
		command.AddCommand(sub)
	}
	return command
}

// printDaemonStarted reports daemon start; started is false when a daemon already ran.
func printDaemonStarted(started bool, logPath, version string) error {
	document := struct {
		Started bool   `json:"started"`
		Version string `json:"version"`
		Log     string `json:"log"`
	}{started, version, logPath}
	return emit(document, func() error {
		out := ui.Stdout
		message := "Daemon started."
		if !started {
			message = "Daemon is already running."
		}
		_, err := fmt.Fprint(
			out,
			out.Status(ui.OK, message)+"\n",
			out.Fields([2]string{"log", out.Path(logPath)}),
		)
		return err
	})
}
