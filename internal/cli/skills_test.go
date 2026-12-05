package cli

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/configstore"
	"github.com/tarik02-org/agx/internal/storage/storagetest"
)

// skillRepository commits a repository holding the skills alpha and beta.
func skillRepository(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "kit.git")
	for _, name := range []string{"alpha", "beta"} {
		path := filepath.Join(dir, "skills", name, "SKILL.md")
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		content := "---\nname: " + name + "\ndescription: " + name + " skill\n---\n"
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, args := range [][]string{
		{"init", "-q", "-b", "main"},
		{"add", "."},
		{"-c", "user.name=agx", "-c", "user.email=agx@example.com", "commit", "-q", "-m", "skills"},
	} {
		cmd := exec.CommandContext(t.Context(), "git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	return dir
}

func TestRemoveSkillPackage(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	path := isolate(t, "{}\n")
	t.Chdir(t.TempDir())
	repo := skillRepository(t)

	var added editDocument
	okJSON(t, &added, "skill", "add", "file://"+filepath.ToSlash(repo), "--skill", "alpha")
	local := readLocal(t)
	if _, ok := local.Lock.Packages["kit"]; !ok {
		t.Fatal("package has no database lock")
	}

	d := failJSON(t, 1, "skill", "remove", "kit/alpha", "--json")
	if !strings.Contains(d.Message, "agx skill remove kit") {
		t.Fatalf("removing a package skill: %s", d.Message)
	}

	// The rule entry skill add wrote goes with the package.
	var removed editDocument
	okJSON(t, &removed, "skill", "remove", "kit")
	if len(removed.Removed) != 1 || removed.Removed[0] != (definitionID{"packages", "kit"}) ||
		len(removed.Disabled) != 1 || removed.Disabled[0] != (definitionID{"skills", "kit/alpha"}) {
		t.Fatalf("skill remove = %+v", removed)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(content), "kit") {
		t.Fatalf("configuration still names the package:\n%s", content)
	}
	if _, ok := readLocal(t).Lock.Packages["kit"]; ok {
		t.Fatal("removed package lock remains")
	}
	okJSON(t, nil, "config", "validate")

	// A reference skill add did not write still needs --force.
	okJSON(t, nil, "skill", "add", "file://"+filepath.ToSlash(repo), "--all")
	local = readLocal(t)
	local.Document["bundles"] = map[string]any{"dev": map[string]any{"skills": []string{"kit/beta"}}}
	if _, err := configstore.Write(
		t.Context(),
		storagetest.State(t, os.Getenv("AGX_STATE")),
		os.Getenv("AGX_CONFIG"),
		local,
	); err != nil {
		t.Fatal(err)
	}
	d = failJSON(t, 1, "skill", "remove", "kit", "--json")
	if !strings.Contains(d.Message, "bundle dev") || strings.Contains(d.Message, "scope") {
		t.Fatalf("removing a package referenced by a bundle: %s", d.Message)
	}
	removed = editDocument{}
	okJSON(t, &removed, "skill", "remove", "kit", "--force")
	want := []definitionID{{"skills", "kit/alpha"}, {"skills", "kit/beta"}}
	if !slices.Equal(removed.Disabled, want) {
		t.Fatalf("skill remove --force disabled %+v, want %+v", removed.Disabled, want)
	}
	if content, err = os.ReadFile(path); err != nil || strings.Contains(string(content), "kit") {
		t.Fatalf("configuration after forced removal: %v\n%s", err, content)
	}
	okJSON(t, nil, "config", "validate")
}

func readLocal(t *testing.T) *config.Local {
	t.Helper()
	local, err := configstore.Read(t.Context(), storagetest.State(t, os.Getenv("AGX_STATE")), os.Getenv("AGX_CONFIG"))
	if err != nil {
		t.Fatal(err)
	}
	return local
}
