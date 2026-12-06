package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"connectrpc.com/connect"
	"github.com/gofrs/flock"
	"google.golang.org/protobuf/types/known/durationpb"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/gen/agx/v1/agxv1connect"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
)

// earlierStopWait bounds waiting for the daemon of an earlier agx to exit. Starting commands give
// up on a daemon after StartupTimeout (10 seconds), so it leaves time for the rest of startup.
var earlierStopWait = 5 * time.Second

// stopEarlierDaemon stops the daemon an agx before ADR 0012 runs for this root configuration, as
// agx daemon stop would, and waits until it exited. Its runtime directory is named after the
// configuration, so commands of this version never find it, and it must not use the state
// database while this daemon migrates it. This one-time upgrade path can go once no installation
// predates ADR 0012.
func stopEarlierDaemon(ctx context.Context, paths platform.Paths) error {
	hash := sha256.Sum256([]byte(paths.Config))
	earlier := platform.Paths{Runtime: filepath.Join(paths.Cache, "runtime", hex.EncodeToString(hash[:6]))}
	lockPath := filepath.Join(earlier.Runtime, "daemon.lock")
	if earlier.Runtime == paths.Runtime {
		return nil
	}
	if _, err := os.Stat(lockPath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	lock := flock.New(lockPath)
	held := func() (bool, error) {
		ok, err := lock.TryRLock()
		if ok {
			_ = lock.Unlock()
		}
		return !ok, err
	}
	if running, err := held(); err != nil || !running {
		return err
	}
	// Its discovery and Stop request are those of this version. One that has none yet is starting,
	// and stopping, and is waited for alike.
	pid := ""
	if d, err := control.ReadDiscovery(earlier); err == nil {
		if d.PID != 0 {
			pid = fmt.Sprintf(" (pid %d)", d.PID)
		}
		client := agxv1connect.NewRuntimeServiceClient(http.DefaultClient, d.URL)
		req := connect.NewRequest(&v1.StopRequest{Grace: durationpb.New(2 * time.Second)})
		req.Header().Set("Authorization", "Bearer "+d.Token)
		call, cancel := context.WithTimeout(ctx, earlierStopWait)
		_, err := client.Stop(call, req)
		cancel()
		if err != nil {
			slog.Warn("cannot stop the daemon of an earlier agx", "error", err)
		}
	}
	deadline := time.Now().Add(earlierStopWait)
	for {
		running, err := held()
		if err != nil || !running {
			return err
		}
		if time.Now().After(deadline) {
			return fmt.Errorf(
				"the daemon of an earlier agx%s still runs for %s; stop it with that version's agx daemon stop, then try again",
				pid,
				paths.Config,
			)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}
