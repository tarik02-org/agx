package configstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/storage/statedb"
)

// Read reads the local configuration.
func Read(ctx context.Context, db *sql.DB) (*config.Local, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	return readLocalRows(ctx, statedb.New(tx))
}

// Write commits changed definitions, rules and locks with a revision check.
func Write(ctx context.Context, db *sql.DB, local *config.Local) (int64, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	q := statedb.New(tx)
	previous, err := readLocalRows(ctx, q)
	if err != nil {
		return 0, err
	}
	if previous.Revision != local.Revision {
		return 0, config.ErrConflict
	}
	if err := unstored(local.Document); err != nil {
		return 0, err
	}
	if err := q.EnsureConfigRevision(ctx); err != nil {
		return 0, err
	}
	for _, kind := range config.Kinds {
		old, next := localObject(previous.Document[string(kind)]), localObject(local.Document[string(kind)])
		for id := range old {
			if _, found := next[id]; !found {
				if err := q.DeleteLocalDefinition(
					ctx,
					definitionKey(kind, id),
				); err != nil {
					return 0, err
				}
			}
		}
		for id, value := range next {
			if reflect.DeepEqual(old[id], value) {
				continue
			}
			key := definitionKey(kind, id)
			if err := q.DeleteLocalDefinition(
				ctx,
				key,
			); err != nil {
				return 0, err
			}
			if err := writeLocalDefinition(
				ctx,
				q,
				key,
				kind,
				id,
				sql.NullString{},
				sql.NullInt64{},
				localObject(value),
			); err != nil {
				return 0, err
			}
		}
	}
	oldScopes, nextScopes := localArray(previous.Document["scopes"]), localArray(local.Document["scopes"])
	for i := range max(len(oldScopes), len(nextScopes)) {
		if i < len(oldScopes) && i < len(nextScopes) && reflect.DeepEqual(oldScopes[i], nextScopes[i]) {
			continue
		}
		if err := q.DeleteLocalScope(ctx, int64(i)); err != nil {
			return 0, err
		}
		if i < len(nextScopes) {
			if err := writeLocalScope(ctx, q, int64(i), localObject(nextScopes[i])); err != nil {
				return 0, err
			}
		}
	}
	if err := writeLocalLocks(ctx, q, previous.Lock.Packages, local.Lock.Packages); err != nil {
		return 0, err
	}
	revision, err := q.AdvanceConfigRevision(
		ctx,
		local.Revision,
	)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return revision, nil
}

// Revision returns the local configuration's revision, or an error text that differs from any.
func Revision(db *sql.DB) string {
	revision, err := statedb.New(db).GetConfigRevision(context.Background())
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "error:" + err.Error()
	}
	return fmt.Sprint(revision)
}

// errSystemPrompts refuses system prompt edits, which local configuration does not store.
var errSystemPrompts = errors.New(
	"local configuration cannot hold system prompt edits; define and select them in a YAML fragment",
)

// unstored finds what local configuration cannot store in a document: system prompt edits, as
// top-level definitions or in the selections of scopes, bundles and harness definitions.
func unstored(document map[string]any) error {
	if _, ok := document[string(config.KindSystemPrompts)]; ok {
		return errSystemPrompts
	}
	selects := func(selection any) bool {
		_, ok := localObject(selection)[string(config.KindSystemPrompts)]
		return ok
	}
	for _, scope := range localArray(document["scopes"]) {
		s := localObject(scope)
		if selects(s["add"]) || selects(s["remove"]) {
			return errSystemPrompts
		}
	}
	for _, bundle := range localObject(document["bundles"]) {
		if selects(bundle) {
			return errSystemPrompts
		}
	}
	for _, harness := range localObject(document["harnesses"]) {
		h := localObject(harness)
		if selects(h["add"]) || selects(h["remove"]) {
			return errSystemPrompts
		}
	}
	return nil
}
