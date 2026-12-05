package daemonstate

import (
	"context"
	"encoding/json"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/secretstore"
	"github.com/tarik02-org/agx/internal/storage/statedb"
)

// Attachment is an MCP server attached to one launch alone through its agx server. It keeps the
// server and secret definitions it was attached with, so removing them from the configuration
// leaves it working, and the environment inputs it reads.
//
// A launch's attachments are saved sealed under the launch grant's hash, so they survive daemon
// replacement with the launch.
type Attachment struct {
	Server  config.MCPServer            `json:"server"`
	Secrets map[config.ID]config.Secret `json:"secrets"`
	Inputs  map[string]string           `json:"inputs"`
}

// Definition is the server as it was attached. JSON leaves out an inline secret, which Secrets
// keeps under the ID the server's auth names.
func (a Attachment) Definition() config.MCPServer {
	server := a.Server
	if secret, inline := a.Secrets[server.Auth.Secret]; inline && secret.Owner != "" {
		server.Auth.Inline = &secret
	}
	return server
}

// SaveAttachment saves the attachment of server id to launch, sealed under grant.
func (s Store) SaveAttachment(ctx context.Context, launch string, grant []byte, id config.ID, a Attachment) error {
	data, err := json.Marshal(a)
	if err != nil {
		return err
	}
	sealed, err := secretstore.Seal(grant, s.attachmentKey(launch, id), string(data))
	if err != nil {
		return err
	}
	return statedb.New(s.db).PutLaunchAttachment(ctx, statedb.PutLaunchAttachmentParams{
		Configuration: s.configuration, Launch: launch, Mcp: string(id), Sealed: sealed,
	})
}

// Attachments reads the saved attachments of launch, unsealing them with grant.
func (s Store) Attachments(ctx context.Context, launch string, grant []byte) (map[config.ID]Attachment, error) {
	rows, err := statedb.New(s.db).ListLaunchAttachments(ctx, statedb.ListLaunchAttachmentsParams{
		Configuration: s.configuration, Launch: launch,
	})
	if err != nil {
		return nil, err
	}
	attachments := map[config.ID]Attachment{}
	for _, row := range rows {
		id := config.ID(row.Mcp)
		data, err := secretstore.Unseal(grant, s.attachmentKey(launch, id), row.Sealed)
		if err != nil {
			return nil, err
		}
		a := Attachment{}
		if err := json.Unmarshal([]byte(data), &a); err != nil {
			return nil, err
		}
		attachments[id] = a
	}
	return attachments, nil
}

func (s Store) DeleteAttachment(ctx context.Context, launch string, id config.ID) error {
	return statedb.New(s.db).DeleteLaunchAttachment(ctx, statedb.DeleteLaunchAttachmentParams{
		Configuration: s.configuration, Launch: launch, Mcp: string(id),
	})
}

// DeleteAttachments removes every saved attachment of launch.
func (s Store) DeleteAttachments(ctx context.Context, launch string) error {
	return statedb.New(s.db).DeleteLaunchAttachments(ctx, statedb.DeleteLaunchAttachmentsParams{
		Configuration: s.configuration, Launch: launch,
	})
}

// attachmentKey binds a sealed attachment to its configuration, launch and server, so a row
// copied to another cannot be opened there. NUL separates parts no path or ID contains.
func (s Store) attachmentKey(launch string, id config.ID) string {
	return s.configuration + "\x00" + launch + "\x00" + string(id)
}
