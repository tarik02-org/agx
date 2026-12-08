// Package storage opens agx's durable state and rebuildable cache databases.
package storage

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"io/fs"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/gofrs/flock"

	"github.com/pressly/goose/v3"
	_ "modernc.org/sqlite"

	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/securefs"
	"github.com/tarik02-org/agx/internal/storage/statedb"
)

//go:generate go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate

//go:embed state/0*.sql cache/0*.sql
var migrations embed.FS

func State(dir string) string { return filepath.Join(dir, "state.db") }
func Cache(dir string) string { return filepath.Join(dir, "cache.db") }

// Open opens the durable state database, creating and upgrading it as needed, and binds it to the
// root configuration, which fails with a platform.BoundError when it belongs to another. The
// daemon opens it once and keeps the handle for its lifetime. An empty configuration, for
// inspecting a database, binds nothing.
//
// A database of a schema before the baseline, which an earlier agx left, is refused with an
// error telling the user to move it away: its history is not migrated.
func Open(ctx context.Context, path, configuration string) (*sql.DB, error) {
	db, err := open(ctx, path, "state")
	if err != nil || configuration == "" {
		return db, err
	}
	if err := bind(ctx, db, filepath.Dir(path), configuration); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

// bind records configuration as the root configuration of the state database, unless it has one,
// which must be configuration.
func bind(ctx context.Context, db *sql.DB, state, configuration string) error {
	q := statedb.New(db)
	if err := q.BindRootConfiguration(ctx, configuration); err != nil {
		return err
	}
	bound, err := q.GetRootConfiguration(ctx)
	if err != nil {
		return err
	}
	if bound != configuration {
		return &platform.BoundError{State: state, Bound: bound, Config: configuration}
	}
	return nil
}

// OpenCache opens the rebuildable cache database as Open does the state database.
func OpenCache(ctx context.Context, path string) (*sql.DB, error) {
	return open(ctx, path, "cache")
}

// LegacyError is a database whose schema predates the oldest migration agx keeps.
type LegacyError struct {
	Path    string
	Version int64
}

func (e *LegacyError) Error() string {
	return fmt.Sprintf(
		"database %s has schema %d from an earlier agx, which this version does not upgrade; "+
			"stop its daemon and remove or rename the file to start afresh "+
			"(local configuration and stored secrets in it are not carried over)",
		e.Path, e.Version,
	)
}

// open opens the database at path with the schema of kind.
func open(ctx context.Context, path, kind string) (*sql.DB, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := securefs.EnsureDir(filepath.Dir(path)); err != nil {
		return nil, err
	}
	if err := securefs.CreatePrivate(path); err != nil {
		return nil, err
	}
	schema, err := fs.Sub(migrations, kind)
	if err != nil {
		return nil, err
	}
	db, err := connect(path)
	if err != nil {
		return nil, err
	}
	provider, err := goose.NewProvider(goose.DialectSQLite3, db, schema)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	var version int64
	err = db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version)
	sources := provider.ListSources()
	latest := sources[len(sources)-1].Version
	if err == nil && kind == "state" {
		var legacy bool
		if legacy, err = legacyState(ctx, db); err == nil && legacy {
			err = &LegacyError{Path: path, Version: version}
		}
	}
	if err == nil && version > latest {
		err = fmt.Errorf("database schema %d is newer than supported schema %d", version, latest)
	}
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	if version == latest {
		useWAL(ctx, db)
		return db, nil
	}
	_ = db.Close()
	if err := migrate(ctx, path, schema); err != nil {
		return nil, err
	}
	db, err = connect(path)
	if err != nil {
		return nil, err
	}
	if err = db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err == nil && version != latest {
		err = fmt.Errorf("database schema %d does not match supported schema %d", version, latest)
	}
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	useWAL(ctx, db)
	return db, nil
}

// useWAL switches the database to write-ahead logging, in which readers never wait on writers:
// in the rollback journal a reader waits on any writer, and one past busy_timeout fails as if
// its data were missing. The mode is stored in the database. SQLite switches only while no other
// connection uses the database and answers SQLITE_BUSY at once otherwise, as when the daemons
// sharing a cache hold it, so a busy switch is left to a later open.
func useWAL(ctx context.Context, db *sql.DB) {
	var journal string
	if err := db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journal); err != nil || journal == "wal" {
		return
	}
	_, _ = db.ExecContext(ctx, "PRAGMA journal_mode=WAL")
}

func migrate(ctx context.Context, path string, schema fs.FS) error {
	// Goose reads schema versions outside its migration transactions. Serialize
	// upgrades across processes; ordinary reads and writes need no application lock.
	lock := flock.New(path + ".migrate.lock")
	if _, err := lock.TryLockContext(ctx, 10*time.Millisecond); err != nil {
		return err
	}
	defer func() { _ = lock.Unlock() }()
	db, err := connect(path)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	provider, err := goose.NewProvider(goose.DialectSQLite3, db, schema)
	if err != nil {
		return err
	}
	_, err = provider.Up(ctx)
	return err
}

// connect begins transactions with BEGIN IMMEDIATE, so a read-modify-write transaction holds the
// write lock from its start instead of failing to upgrade a read; read-only transactions
// (sql.TxOptions.ReadOnly) begin deferred.
func connect(path string) (*sql.DB, error) {
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(path)}
	// A Windows drive letter belongs to the URI path, not its hostname.
	if !strings.HasPrefix(u.Path, "/") {
		u.Path = "/" + u.Path
	}
	q := url.Values{"_pragma": {"busy_timeout(5000)", "foreign_keys(ON)"}, "_txlock": {"immediate"}}
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	// Readers run beside a writer in WAL, but SQLite takes one writer at a time and others wait in
	// its busy handler, which gives up after busy_timeout. A small pool lets reads proceed while
	// keeping further writers queued in database/sql, which has no such deadline.
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(4)
	return db, nil
}

// legacyState reports whether db is a state database an agx before the squashed baseline left.
// Every schema of that history, and none since, has the per-root configurations table; its schema
// numbers overlap the baseline's, so they cannot tell it apart.
func legacyState(ctx context.Context, db *sql.DB) (bool, error) {
	var legacy bool
	err := db.QueryRowContext(
		ctx,
		"SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'configurations')",
	).Scan(&legacy)
	return legacy, err
}
