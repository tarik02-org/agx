// Package daemonstate keeps what a daemon saves in the state database for the daemon after it:
// its port, the launches it revoked, and the MCP servers attached to single launches.
package daemonstate

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/tarik02-org/agx/internal/storage/statedb"
)

// RevokedRetention is how long a revoked launch stays refused for attaching. A wrapper attaches
// within seconds of a daemon coming back, so this outlasts any daemon downtime that matters.
const RevokedRetention = 7 * 24 * time.Hour

// Store keeps the state of the daemon of one configuration.
type Store struct {
	db            *sql.DB
	configuration string
}

func New(db *sql.DB, configuration string) Store {
	return Store{db: db, configuration: configuration}
}

// State is what a daemon keeps for the next one. Launches are not in it: their wrappers attach
// them again (AttachLaunch).
type State struct {
	// Port is the listener port, which the next daemon binds again so that the endpoint URLs
	// harnesses hold stay valid.
	Port int
	// Revoked maps launches revoked within RevokedRetention to when, so that their wrappers
	// cannot attach them again.
	Revoked map[string]time.Time
}

// Load reads the saved state, with the revocations still within RevokedRetention of now.
func (s Store) Load(now time.Time) (State, error) {
	state := State{Revoked: map[string]time.Time{}}
	q := statedb.New(s.db)
	port, err := q.GetDaemonPort(context.Background(), s.configuration)
	state.Port = int(port)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return state, err
	}
	rows, err := q.ListRevocations(context.Background(), statedb.ListRevocationsParams{
		Configuration: s.configuration, RevokedAt: now.Add(-RevokedRetention).UnixNano(),
	})
	if err != nil {
		return state, err
	}
	for _, row := range rows {
		state.Revoked[row.Launch] = time.Unix(0, row.RevokedAt)
	}
	return state, nil
}

// Save keeps the port and revocations together, forgetting revocations past RevokedRetention.
func (s Store) Save(state State) error {
	tx, err := s.db.BeginTx(context.Background(), nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	q := statedb.New(tx)
	ctx := context.Background()
	if err := q.PutDaemonPort(
		ctx,
		statedb.PutDaemonPortParams{Configuration: s.configuration, Port: int64(state.Port)},
	); err != nil {
		return err
	}
	for id, at := range state.Revoked {
		if time.Since(at) < RevokedRetention {
			if err := q.PutRevocation(
				ctx,
				statedb.PutRevocationParams{Configuration: s.configuration, Launch: id, RevokedAt: at.UnixNano()},
			); err != nil {
				return err
			}
		}
	}
	if err := q.PruneRevocations(
		ctx,
		statedb.PruneRevocationsParams{
			Configuration: s.configuration,
			RevokedAt:     time.Now().Add(-RevokedRetention).UnixNano(),
		},
	); err != nil {
		return err
	}
	return tx.Commit()
}
