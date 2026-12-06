package platform

import (
	"path/filepath"
	"testing"
)

func TestConfigurationsGetSeparateStateAndRuntime(t *testing.T) {
	dir := t.TempDir()
	stateRoot := filepath.Join(dir, "state")
	t.Setenv("AGX_STATE", stateRoot)
	derive := func(config string) Paths {
		t.Helper()
		p := Paths{Config: filepath.Join(dir, config, "agx.yaml"), Cache: filepath.Join(dir, "cache")}
		if err := p.Derive(); err != nil {
			t.Fatal(err)
		}
		return p
	}
	a, b := derive("a"), derive("b")
	if a.State == b.State || a.Runtime == b.Runtime {
		t.Fatalf("configurations share state %s or runtime %s", a.State, a.Runtime)
	}
	for _, p := range []Paths{a, b} {
		if p.StateRoot != stateRoot || filepath.Dir(p.State) != stateRoot {
			t.Errorf("state %s of %s is not a directory of AGX_STATE", p.State, p.Config)
		}
		if p.Cache != a.Cache {
			t.Errorf("cache %s is not shared", p.Cache)
		}
	}
	if again := derive("a"); again.State != a.State {
		t.Errorf("state of one configuration moved from %s to %s", a.State, again.State)
	}
}
