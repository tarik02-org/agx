package configstore

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/tarik02-org/agx/internal/config"
)

func Load(root string, db *sql.DB, opts config.Options) (*config.Config, error) {
	local, err := Read(context.Background(), db, root)
	var revision string
	if err != nil {
		revision = "error:" + err.Error()
	} else {
		revision = fmt.Sprint(local.Revision)
	}
	if opts.Inputs != nil {
		opts.Inputs.TrackRevision(revision, func() string { return Revision(db, root) })
	}
	if err != nil {
		return nil, fmt.Errorf("load local configuration: %w", err)
	}
	opts.Local = local
	return config.Load(root, opts)
}
