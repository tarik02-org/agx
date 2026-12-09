package configstore

import (
	"context"
	"reflect"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/storage/statedb"
)

func readLocalLocks(ctx context.Context, q *statedb.Queries, out *config.Local) error {
	locks, err := q.ListLocalPackageLocks(ctx)
	if err != nil {
		return err
	}
	for _, r := range locks {
		out.Lock.Packages[config.ID(r.ID)] = config.LockedPackage{
			Source:   config.Package{Path: r.Path, Git: r.Git, Ref: r.Ref, Hash: r.SourceHash, Subdir: r.Subdir},
			Revision: r.Revision,
			Hash:     r.Hash,
		}
	}
	deps, err := q.ListLocalPackageDependencies(ctx)
	if err != nil {
		return err
	}
	for _, r := range deps {
		lock := out.Lock.Packages[config.ID(r.Package)]
		lock.Dependencies = append(lock.Dependencies, config.ID(r.Dependency))
		out.Lock.Packages[config.ID(r.Package)] = lock
	}
	return nil
}

func writeLocalLocks(
	ctx context.Context,
	q *statedb.Queries,
	previous, next map[config.ID]config.LockedPackage,
) error {
	for id, old := range previous {
		if value, found := next[id]; found && reflect.DeepEqual(old, value) {
			continue
		}
		if err := q.DeleteLocalPackageLock(
			ctx,
			string(id),
		); err != nil {
			return err
		}
	}
	for id, lock := range next {
		if old, found := previous[id]; found && reflect.DeepEqual(old, lock) {
			continue
		}
		if err := q.InsertLocalPackageLock(
			ctx,
			statedb.InsertLocalPackageLockParams{
				ID:         string(id),
				Path:       lock.Source.Path,
				Git:        lock.Source.Git,
				Ref:        lock.Source.Ref,
				SourceHash: lock.Source.Hash,
				Subdir:     lock.Source.Subdir,
				Revision:   lock.Revision,
				Hash:       lock.Hash,
			},
		); err != nil {
			return err
		}
		for i, dependency := range lock.Dependencies {
			if err := q.InsertLocalPackageDependency(
				ctx,
				statedb.InsertLocalPackageDependencyParams{
					Package:    string(id),
					Position:   int64(i),
					Dependency: string(dependency),
				},
			); err != nil {
				return err
			}
		}
	}
	return nil
}
