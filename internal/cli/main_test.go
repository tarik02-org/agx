package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"github.com/tarik02-org/agx/internal/cli/daemonclient"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/daemoncmd"
	"github.com/tarik02-org/agx/internal/platform"
)

func TestMain(m *testing.M) {
	if os.Getenv("AGX_TEST_DAEMON") == "1" && filepath.Base(os.Args[0]) == "agxd" {
		keyring.MockInit()
		os.Exit(daemoncmd.Run(context.Background(), os.Args[1:], os.Stdout, os.Stderr))
	}
	if output := os.Getenv("AGX_TEST_HARNESS_OUTPUT"); output != "" {
		content := []byte(os.Getenv("DEFINED"))
		if os.Getenv("AGX_TEST_HARNESS_DETAILS") == "1" {
			directory, err := os.Getwd()
			if err != nil {
				os.Exit(1)
			}
			content, err = json.Marshal(nativeClientInvocation{
				Arguments: os.Args[1:], Directory: directory,
				Username: os.Getenv("OPENCODE_USERNAME"), Password: os.Getenv("OPENCODE_PASSWORD"),
				Defined: os.Getenv("DEFINED"),
			})
			if err != nil {
				os.Exit(1)
			}
		}
		if err := os.WriteFile(output, content, 0o600); err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func stopTestDaemons(t *testing.T, cache string) {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(cache, "runtime", "*", "daemon.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range files {
		data, err := os.ReadFile(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			t.Error(err)
			continue
		}
		var discovery control.Discovery
		if err := json.Unmarshal(data, &discovery); err != nil {
			t.Error(err)
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		daemon := daemonclient.Dial(discovery)
		if _, err := daemonclient.Stop(ctx, daemon, true, 0); err != nil && !daemonclient.Gone(err) {
			t.Error(err)
		}
		if err := daemonclient.AwaitExit(ctx, platform.Paths{Runtime: filepath.Dir(path)}, 10*time.Second); err != nil {
			t.Error(err)
		}
		cancel()
	}
}
