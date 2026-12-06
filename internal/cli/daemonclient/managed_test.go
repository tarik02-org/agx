package daemonclient

import (
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/gofrs/flock"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/gen/agx/v1/agxv1connect"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/securefs"
)

func TestAwaitManagedRequiresNewReadyInstance(t *testing.T) {
	paths := platform.Paths{Runtime: t.TempDir()}
	server := httptest.NewServer(connect.NewUnaryHandler(
		agxv1connect.RuntimeServiceGetRuntimeProcedure,
		func(ctx context.Context, req *connect.Request[v1.GetRuntimeRequest]) (*connect.Response[v1.GetRuntimeResponse], error) {
			if req.Header().Get("Authorization") != "Bearer test-credential" {
				return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("wrong credential"))
			}
			return connect.NewResponse(&v1.GetRuntimeResponse{}), nil
		},
	))
	defer server.Close()
	if err := os.MkdirAll(paths.Runtime, 0o700); err != nil {
		t.Fatal(err)
	}
	discovery := control.Discovery{
		URL: server.URL, Token: "test-credential", InstanceID: "previous", Managed: true,
	}
	holdStartupLock(t, paths)
	file := filepath.Join(paths.Runtime, "daemon.json")
	if err := securefs.WritePrivateJSON(file, discovery); err != nil {
		t.Fatal(err)
	}
	_, err := AwaitManaged(t.Context(), paths, "previous", 20*time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("old healthy instance satisfied restart: %v", err)
	}
	discovery.InstanceID, discovery.Token = "replacement", "wrong-credential"
	if err := securefs.WritePrivateJSON(file, discovery); err != nil {
		t.Fatal(err)
	}
	_, err = AwaitManaged(t.Context(), paths, "previous", 20*time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unauthenticated replacement satisfied restart: %v", err)
	}
	discovery.Token = "test-credential"
	if err := securefs.WritePrivateJSON(file, discovery); err != nil {
		t.Fatal(err)
	}
	c, err := AwaitManaged(t.Context(), paths, "previous", time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if c.Discovery.InstanceID != "replacement" {
		t.Fatalf("restart connected to %q", c.Discovery.InstanceID)
	}
}

// A daemon that refuses new work as stopping, or closed its listener while it still holds the
// startup lock, is waited for: a daemon started meanwhile would find the lock taken and exit.
func TestStoppingDaemonIsAwaited(t *testing.T) {
	paths := platform.Paths{Runtime: t.TempDir()}
	server := httptest.NewServer(connect.NewUnaryHandler(
		agxv1connect.RuntimeServiceGetRuntimeProcedure,
		func(context.Context, *connect.Request[v1.GetRuntimeRequest]) (*connect.Response[v1.GetRuntimeResponse], error) {
			err := connect.NewError(connect.CodeUnavailable, errors.New("daemon stopping"))
			err.Meta().Set(control.StoppingHeader, "1")
			return nil, err
		},
	))
	defer server.Close()
	holdStartupLock(t, paths)
	if err := securefs.WritePrivateJSON(
		filepath.Join(paths.Runtime, "daemon.json"),
		control.Discovery{URL: server.URL, Token: "token", InstanceID: "stopping"},
	); err != nil {
		t.Fatal(err)
	}
	if _, _, state := probeDaemon(t.Context(), paths); state.action() != awaitNewDaemon {
		t.Errorf("daemon refusing work as stopping: %+v", state)
	}
	server.Close()
	if _, _, state := probeDaemon(t.Context(), paths); state.action() != awaitNewDaemon {
		t.Errorf("daemon with its listener closed: %+v", state)
	}
}

// A daemon that took the startup lock from a crashed one looks stopping until it replaced the
// crashed one's discovery; it is used once it answers, not waited for until it exits. A lock freed
// meanwhile means none is coming.
func TestAwaitNextUsesReplacementDaemon(t *testing.T) {
	paths := platform.Paths{Runtime: t.TempDir()}
	file := filepath.Join(paths.Runtime, "daemon.json")
	crashed := httptest.NewServer(nil)
	crashed.Close()
	if err := securefs.WritePrivateJSON(
		file,
		control.Discovery{URL: crashed.URL, Token: "token", InstanceID: "crashed"},
	); err != nil {
		t.Fatal(err)
	}
	lock := flock.New(filepath.Join(paths.Runtime, "daemon.lock"))
	if ok, err := lock.TryLock(); err != nil || !ok {
		t.Fatalf("startup lock: %v %v", ok, err)
	}
	replacement := httptest.NewServer(connect.NewUnaryHandler(
		agxv1connect.RuntimeServiceGetRuntimeProcedure,
		func(context.Context, *connect.Request[v1.GetRuntimeRequest]) (*connect.Response[v1.GetRuntimeResponse], error) {
			return connect.NewResponse(&v1.GetRuntimeResponse{}), nil
		},
	))
	defer replacement.Close()
	go func() {
		time.Sleep(200 * time.Millisecond)
		_ = securefs.WritePrivateJSON(file, control.Discovery{URL: replacement.URL, Token: "token", InstanceID: "next"})
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if c, err := awaitNext(ctx, paths); err != nil || c == nil || c.Discovery.InstanceID != "next" {
		t.Fatalf("awaiting the replacement daemon: %+v, %v", c, err)
	}

	if err := securefs.WritePrivateJSON(
		file,
		control.Discovery{URL: crashed.URL, Token: "token", InstanceID: "crashed"},
	); err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(200 * time.Millisecond)
		_ = lock.Unlock()
	}()
	if c, err := awaitNext(ctx, paths); err != nil || c != nil {
		t.Fatalf("awaiting a daemon that exited: %+v, %v", c, err)
	}
}
