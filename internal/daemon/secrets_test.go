package daemon

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/internal/auth"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/secretstore"
	"github.com/tarik02-org/agx/internal/storage/storagetest"
)

// poolOpener opens real sessions to an in-process MCP server and counts opens and closes.
func poolOpener(t *testing.T, opened, closed *atomic.Int32) mcpclient.Opener {
	server := mcp.NewServer(&mcp.Implementation{Name: "pool-test", Version: "1"}, nil)
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil)
	return func(ctx context.Context) (*mcp.ClientSession, *mcpruntime.Endpoint, func(), error) {
		session, closer, err := mcpclient.Connect(ctx, handler)
		if err != nil {
			t.Error(err)
			return nil, nil, nil, err
		}
		opened.Add(1)
		return session, nil, func() {
			closer()
			closed.Add(1)
		}, nil
	}
}

// eventually waits for check to hold. Its budget only bounds a hang: under parallel load a
// stream reopening and a fetch settling can take well over the few hundred milliseconds they
// take alone.
func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestLogoutAllResetsOrphansWithBrokenConfiguration(t *testing.T) {
	paths := platform.Paths{Config: filepath.Join(t.TempDir(), "broken.yaml")}
	if err := os.WriteFile(paths.Config, []byte("broken: ["), 0o600); err != nil {
		t.Fatal(err)
	}
	state := t.TempDir()
	s := &Server{
		paths:   paths,
		manager: auth.New("", secretstore.New(storagetest.State(t, state), state, paths.ConfigID())),
		clients: mcpclient.NewPool(),
		shared:  mcpruntime.NewShared(t.Context(), "test", nil),
	}
	t.Cleanup(s.clients.CloseAll)
	t.Cleanup(s.shared.Close)
	var opened, closed atomic.Int32
	c, err := s.clients.Acquire(t.Context(), t.Context(), "deleted-definition", "", poolOpener(t, &opened, &closed))
	if err != nil {
		t.Fatal(err)
	}
	s.clients.Release(c)
	if _, err := s.Logout(t.Context(), connect.NewRequest(&v1.LogoutRequest{All: true})); err != nil {
		t.Fatal(err)
	}
	if closed.Load() != 1 {
		t.Fatal("orphaned session still open")
	}
}
