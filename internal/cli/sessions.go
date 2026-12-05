package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"slices"
	"strings"
	"time"

	"connectrpc.com/connect"
	"github.com/charmbracelet/x/ansi"
	"github.com/dustin/go-humanize"
	"github.com/spf13/cobra"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/cli/daemonclient"
	"github.com/tarik02-org/agx/internal/cli/launcher"
	"github.com/tarik02-org/agx/internal/cli/ui"
	"github.com/tarik02-org/agx/internal/cli/wrapper"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/sessions"
)

func sessionsCommand(a *app) *cobra.Command {
	all := false
	cmd := &cobra.Command{
		Use:     "sessions [query]",
		Short:   "List harness sessions to resume, here or in every directory",
		GroupID: "harness",
		RunE: func(cmd *cobra.Command, args []string) error {
			directory, err := workingDirectory()
			if err != nil {
				return err
			}
			listing, err := listSessions(cmd.Context(), a.paths, a.registry, a.harnesses, nil)
			if err != nil {
				return err
			}
			entries := listing.Entries
			if !all {
				entries = sessions.Within(entries, directory)
			}
			query := strings.Join(args, " ")
			entries = sessions.Search(entries, query)
			errs := map[string]string{}
			for name, err := range listing.Errors {
				errs[name] = err.Error()
			}
			document := struct {
				Sessions []sessions.Entry `json:"sessions"`
				Files    sessions.Stats   `json:"files"`
				// Errors holds why a harness's sessions could not be listed, by built-in name.
				Errors map[string]string `json:"errors"`
			}{entries, listing.Stats, errs}
			return emit(document, func() error {
				reportListing(listing)
				return printSessions(entries, directory, all, query != "")
			})
		},
	}
	cmd.Flags().BoolVar(&all, "all", false, "list sessions of every directory, not only this one and below")
	return cmd
}

func workingDirectory() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	return platform.Canonical(cwd)
}

// listSessions lists every store and resumes recorded sessions with their definition while it
// still exists for the same built-in; others resume with their built-in.
func listSessions(
	ctx context.Context,
	paths platform.Paths,
	registry adapters.Registry,
	harnesses wrapper.Definitions,
	publish func(sessions.Listing, bool) error,
) (sessions.Listing, error) {
	var localErr *wrapper.LocalConfigError
	if errors.As(harnesses.Err, &localErr) {
		return sessions.Listing{}, harnesses.Err
	}
	directory, err := os.Getwd()
	if err != nil {
		return sessions.Listing{}, err
	}
	stores, problems := sessions.Stores(registry, directory, os.Getenv)
	var last sessions.Listing
	deliver := func(listing sessions.Listing, fresh bool) error {
		if listing.Errors == nil {
			listing.Errors = map[string]error{}
		}
		maps.Copy(listing.Errors, problems)
		for i := range listing.Entries {
			entry := &listing.Entries[i]
			if entry.SourceID != "" {
				continue
			}
			if h, err := harnesses.Config.Harness(entry.Harness); err != nil || h.Builtin != entry.Builtin {
				entry.Harness = entry.Builtin
			}
		}
		last = listing
		if publish != nil {
			return publish(listing, fresh)
		}
		return nil
	}
	client, err := daemonclient.Connect(ctx, paths, daemonclient.Autostart(harnesses.Config))
	if err != nil {
		return sessions.Listing{}, err
	}
	stream, err := client.Runtime.ListSessions(
		ctx,
		connect.NewRequest(&v1.ListSessionsRequest{Stores: stores, FreshOnly: publish == nil}),
	)
	if err != nil {
		return sessions.Listing{}, err
	}
	defer func() { _ = stream.Close() }()
	fresh := false
	for stream.Receive() {
		message := stream.Msg()
		listing := sessions.Listing{
			Entries: []sessions.Entry{},
			Errors:  map[string]error{},
			Stats: sessions.Stats{
				Parsed:    int(message.Parsed),
				Cached:    int(message.Cached),
				Malformed: int(message.Malformed),
			},
		}
		for name, problem := range message.Errors {
			listing.Errors[name] = errors.New(problem)
		}
		for _, entry := range message.Sessions {
			listing.Entries = append(
				listing.Entries,
				sessions.Entry{
					Session: adapters.Session{
						ID:        entry.Id,
						Directory: entry.Directory,
						Title:     entry.Title,
						Message:   entry.Message,
						Started:   entry.StartedAt.AsTime(),
						Updated:   entry.UpdatedAt.AsTime(),
					},
					Builtin:  entry.Builtin,
					Harness:  entry.Harness,
					Recorded: entry.Recorded,
					SourceID: entry.SourceId, ScopeID: entry.ScopeId, Online: entry.Online,
				},
			)
		}
		if err := deliver(listing, message.Fresh); err != nil {
			return sessions.Listing{}, err
		}
		fresh = message.Fresh
	}
	if err := stream.Err(); err != nil {
		return sessions.Listing{}, err
	}
	if !fresh {
		return sessions.Listing{}, errors.New("session listing ended without a fresh result")
	}
	return last, nil
}

func reportListing(listing sessions.Listing) {
	for _, name := range slices.Sorted(maps.Keys(listing.Errors)) {
		ui.Diagnose(ui.Warn, "cannot list %s sessions: %v", name, listing.Errors[name])
	}
	if n := listing.Stats.Malformed; n > 0 && ui.Stderr.Terminal() {
		ui.Note(fmt.Sprintf("Skipped %s.", plural(n, "unreadable session file")))
	}
}

func listingNotes(listing sessions.Listing) []string {
	notes := []string{}
	for _, name := range slices.Sorted(maps.Keys(listing.Errors)) {
		notes = append(notes, fmt.Sprintf("Cannot list %s sessions: %v", name, listing.Errors[name]))
	}
	if n := listing.Stats.Malformed; n > 0 {
		notes = append(notes, fmt.Sprintf("Skipped %s.", plural(n, "unreadable session file")))
	}
	return notes
}

func printSessions(entries []sessions.Entry, directory string, all, searched bool) error {
	out := ui.Stdout
	if len(entries) == 0 {
		message := "No sessions."
		switch {
		case searched:
			message = "No matching sessions."
		case !all:
			message = "No sessions in this directory; agx sessions --all lists every directory."
		}
		_, err := fmt.Fprintln(out, out.Muted(message))
		return err
	}
	now := time.Now()
	headers := []string{"HARNESS", "UPDATED", "SESSION", "DIRECTORY", "TITLE"}
	rows := [][]string{}
	fixed := []int{len(headers[0]), len(headers[1]), len(headers[2]), len(headers[3])}
	for _, e := range entries {
		row := []string{
			e.Harness,
			humanize.RelTime(e.Updated, now, "ago", "from now"),
			e.ID,
			ui.ShortPath(e.Directory, directory),
		}
		for i, cell := range row {
			fixed[i] = max(fixed[i], ansi.StringWidth(cell))
		}
		title := cmp.Or(e.Title, e.Message)
		if e.SourceID != "" && !e.Online {
			title = "(offline) " + title
		}
		rows = append(rows, append(row, title))
	}
	// On a terminal the title takes what the other columns leave; identifiers are never cut.
	if width := out.Width(); width > 0 {
		room := width
		for _, w := range fixed {
			room -= w + 2
		}
		room = max(room, 20)
		for _, row := range rows {
			row[4] = ansi.Truncate(row[4], room, "…")
		}
	}
	for _, row := range rows {
		row[0] = out.ID(row[0])
		row[1] = out.Muted(row[1])
		row[2] = out.ID(row[2])
		row[3] = out.Path(row[3])
	}
	_, err := io.WriteString(out, out.Table(headers, rows, 3))
	return err
}

// runLauncher opens the launcher and then starts or resumes the chosen harness. The launcher has
// released the terminal by the time the harness starts.
func runLauncher(ctx context.Context, a *app) error {
	directory, err := workingDirectory()
	if err != nil {
		return err
	}
	loaded := make(chan wrapper.Definitions, 1)
	opts := launcher.Options{
		Directory: directory, Profile: ui.Stdout.Profile(),
		LoadSessions: func(ctx context.Context, publish func(launcher.SessionUpdate) error) error {
			loader := &app{paths: a.paths, registry: a.registry, builtins: a.builtins}
			_, _ = loader.localConfigContext(ctx)
			harnesses := loader.fragments()
			loaded <- harnesses
			notes := []string{}
			if harnesses.Err != nil {
				notes = append(notes, fmt.Sprintf("Only built-ins: configuration did not load: %v", harnesses.Err))
			}
			names, err := launcherHarnesses(harnesses.Config, a.registry)
			if err != nil {
				return err
			}
			if err := publish(launcher.SessionUpdate{Harnesses: names, Notes: notes, Loading: true}); err != nil {
				return err
			}
			_, err = listSessions(
				ctx,
				a.paths,
				a.registry,
				harnesses,
				func(listing sessions.Listing, fresh bool) error {
					return publish(
						launcher.SessionUpdate{
							Entries: listing.Entries,
							Notes:   append(slices.Clone(notes), listingNotes(listing)...),
							Loading: !fresh,
						},
					)
				},
			)
			return err
		},
	}
	choice, err := launcher.Run(ctx, opts)
	if err != nil {
		return err
	}
	switch choice.Action {
	case launcher.Quit:
		return nil
	case launcher.Interrupt:
		return &wrapper.ExitError{Code: 130}
	case launcher.Start:
		return wrapper.Run(ctx, a.paths, a.registry, <-loaded, choice.Harness, nil, "")
	case launcher.Resume:
		return resumeSession(ctx, a.paths, a.registry, <-loaded, choice.Session, choice.Harness)
	}
	return nil
}

// launcherHarnesses lists the harnesses the launcher offers: built-ins first, then definitions,
// each in name order. Hidden ones still run by name, and so do protocol servers such as ACP
// agents, which a terminal cannot drive; disabled ones are not launchable.
func launcherHarnesses(c *config.Config, registry adapters.Registry) ([]launcher.Harness, error) {
	out := []launcher.Harness{}
	names := registry.Launchable(c)
	for _, builtin := range []bool{true, false} {
		for _, name := range names {
			h, err := c.Harness(name)
			if err != nil {
				return nil, err
			}
			if adapter, ok := registry.Adapter(h.Builtin); ok {
				if t, ok := adapter.(adapters.Threads); ok && t.ThreadServer(h, nil) {
					continue
				}
			}
			if (h.Builtin == name) == builtin && !h.Hidden {
				out = append(out, launcher.Harness{Name: name, Builtin: h.Builtin, DisplayName: h.DisplayName})
			}
		}
	}
	return out, nil
}

// resumeSession runs `agx <name> <resume arguments>` in the session's directory, so the
// directory's resources apply and the launch classifies as a resume.
func resumeSession(
	ctx context.Context,
	paths platform.Paths,
	registry adapters.Registry,
	harnesses wrapper.Definitions,
	session sessions.Entry,
	name string,
) error {
	if session.SourceID != "" {
		h, err := harnesses.Config.Harness(name)
		if err != nil {
			return fmt.Errorf("cannot resume session with harness %s: %w", name, err)
		}
		if h.Builtin != session.Builtin {
			return fmt.Errorf("session harness %s now uses %s instead of %s", name, h.Builtin, session.Builtin)
		}
	}
	adapter, ok := registry.Adapter(session.Builtin)
	if !ok {
		return fmt.Errorf("no adapter for harness %s", session.Builtin)
	}
	resumer, ok := adapter.(adapters.Resumer)
	if !ok {
		return fmt.Errorf("harness %s cannot resume native sessions", session.Builtin)
	}
	info, err := os.Stat(session.Directory)
	if errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("session directory %s no longer exists: %w", session.Directory, err)
	}
	if err == nil && !info.IsDir() {
		return fmt.Errorf("session directory %s no longer exists", session.Directory)
	}
	if err != nil {
		return err
	}
	if err := os.Chdir(session.Directory); err != nil {
		return err
	}
	return wrapper.Run(ctx, paths, registry, harnesses, name, resumer.Resume(session.Session), session.ID)
}
