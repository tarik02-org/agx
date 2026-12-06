// Package storage opens agx's durable state and rebuildable cache databases.
package storage

import (
	"context"
	"database/sql"
	"embed"
	"errors"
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

// boundVersion is the state schema that records the root configuration; the next one drops the
// rows of other configurations.
const boundVersion = 7

// Open opens the durable state database, creating and upgrading it as needed, and binds it to the
// root configuration, which fails with a platform.BoundError when it belongs to another. The
// daemon opens it once and keeps the handle for its lifetime. An empty configuration, for
// inspecting a database, binds nothing; upgrading an unbound one keeps no configuration's rows.
//
// An unbound database with rows of one root belongs to that root. One with rows of several, which
// their daemons shared, belongs to the default root configuration: binding it to another would
// drop the default one's local configuration.
func Open(ctx context.Context, path, configuration string) (*sql.DB, error) {
	var bind func(context.Context, *sql.DB) error
	if configuration != "" {
		bind = func(ctx context.Context, db *sql.DB) error {
			q := statedb.New(db)
			bound, err := q.GetRootConfiguration(ctx)
			if errors.Is(err, sql.ErrNoRows) {
				bound, err = owner(ctx, db, configuration)
				if err == nil && bound == configuration {
					err = q.BindRootConfiguration(ctx, configuration)
					if err == nil {
						// Another process may have bound it meanwhile.
						bound, err = q.GetRootConfiguration(ctx)
					}
				}
			}
			if err != nil {
				return err
			}
			if bound != configuration {
				return &platform.BoundError{State: filepath.Dir(path), Bound: bound, Config: configuration}
			}
			return nil
		}
	}
	db, err := open(ctx, path, "state", bind)
	if err != nil || bind == nil {
		return db, err
	}
	if err := bind(ctx, db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

// owner returns the root configuration an unbound state database belongs to, configuration when
// it has rows of no root.
func owner(ctx context.Context, db *sql.DB, configuration string) (string, error) {
	var version int64
	if err := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return "", err
	}
	query := "SELECT root FROM configurations"
	// Until schema 8 the daemon's own rows name their configuration too.
	if version == boundVersion {
		query += " UNION SELECT configuration FROM daemon_state UNION SELECT configuration FROM launch_attachments"
	}
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return "", err
	}
	defer func() { _ = rows.Close() }()
	var roots []string
	for rows.Next() {
		var root string
		if err := rows.Scan(&root); err != nil {
			return "", err
		}
		roots = append(roots, root)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	switch len(roots) {
	case 0:
		return configuration, nil
	case 1:
		return roots[0], nil
	}
	return platform.DefaultConfig()
}

// OpenCache opens the rebuildable cache database as Open does the state database.
func OpenCache(ctx context.Context, path string) (*sql.DB, error) {
	return open(ctx, path, "cache", nil)
}

// open opens the database at path with the schema of kind; an upgrade across boundVersion runs
// bind there.
func open(ctx context.Context, path, kind string, bind func(context.Context, *sql.DB) error) (*sql.DB, error) {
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
	if err := migrate(ctx, path, schema, bind); err != nil {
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

func migrate(ctx context.Context, path string, schema fs.FS, bind func(context.Context, *sql.DB) error) error {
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
	if bind != nil {
		if _, err := provider.UpTo(ctx, boundVersion); err != nil {
			return err
		}
		if err := bind(ctx, db); err != nil {
			return err
		}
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
