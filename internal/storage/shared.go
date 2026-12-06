package storage

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"slices"

	"github.com/tarik02-org/agx/internal/securefs"
)

// AdoptShared gives the configuration at root the state database in sharedDir, which the
// daemons of all configurations shared before each had its own (ADR 0037), by copying it to
// State(dir) when dir has none yet. It reports whether it did.
//
// Only one configuration adopts it: the default root if its daemon used it, or else the only
// root whose daemon did. A copy for each would leave one rotating OAuth refresh token with several
// daemons, and a server that detects its reuse revokes the login. Others start empty. The shared
// database stays as it was, for agx versions before ADR 0037 and for copying by hand.
func AdoptShared(ctx context.Context, sharedDir, dir, root string, isDefault bool) (bool, error) {
	path := State(dir)
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	shared := State(sharedDir)
	if _, err := os.Stat(shared); errors.Is(err, fs.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	db, err := connect(shared)
	if err != nil {
		return false, err
	}
	defer func() { _ = db.Close() }()
	// Every daemon saved its port under its root when it started.
	rows, err := db.QueryContext(ctx, "SELECT configuration FROM daemon_state")
	if err != nil {
		return false, fmt.Errorf("read %s: %w", shared, err)
	}
	var roots []string
	for rows.Next() {
		var r string
		if err := rows.Scan(&r); err != nil {
			_ = rows.Close()
			return false, err
		}
		roots = append(roots, r)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return false, err
	}
	if !slices.Contains(roots, root) || (!isDefault && len(roots) > 1) {
		return false, nil
	}
	if err := securefs.EnsureDir(dir); err != nil {
		return false, err
	}
	temp := path + ".adopting"
	if err := os.Remove(temp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	// VACUUM INTO copies a consistent snapshot, including what the write-ahead log holds, while
	// daemons of earlier versions may still be writing.
	if _, err := db.ExecContext(ctx, "VACUUM INTO ?", temp); err != nil {
		return false, fmt.Errorf("copy %s: %w", shared, err)
	}
	if err := securefs.MakePrivate(temp); err != nil {
		return false, err
	}
	if err := keepRowsOf(ctx, temp, root); err != nil {
		_ = os.Remove(temp)
		return false, err
	}
	return true, os.Rename(temp, path)
}

// keepRowsOf removes the rows other configurations' daemons kept in the copy at path, which the
// schema no longer tells apart. Their local configuration stays, keyed by root and never read.
func keepRowsOf(ctx context.Context, path, root string) error {
	db, err := connect(path)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	// Revocations go with their daemon_state rows.
	if _, err := db.ExecContext(ctx, "DELETE FROM daemon_state WHERE configuration <> ?", root); err != nil {
		return err
	}
	var attachments bool
	if err := db.QueryRowContext(
		ctx, "SELECT count(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'launch_attachments'",
	).Scan(&attachments); err != nil {
		return err
	}
	if attachments {
		if _, err := db.ExecContext(ctx, "DELETE FROM launch_attachments WHERE configuration <> ?", root); err != nil {
			return err
		}
	}
	return db.Close()
}
