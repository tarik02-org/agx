package icons

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func TestSkillInterface(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\nicon")
	for _, tc := range []struct {
		name, metadata      string
		wantColor, wantIcon string
		outside             bool
	}{
		{
			name:      "declared",
			metadata:  "interface:\n  brand_color: \"#3B82F6\"\n  icon_small: ./assets/small.png\n",
			wantColor: "#3B82F6",
			wantIcon:  "data:image/png;base64," + base64.StdEncoding.EncodeToString(png),
		},
		{name: "not a color", metadata: "interface:\n  brand_color: blue\n"},
		{name: "not an image", metadata: "interface:\n  icon_small: ./assets/small.txt\n"},
		{name: "outside the skill", metadata: "interface:\n  icon_small: ../outside.png\n", outside: true},
		{name: "no interface", metadata: "policy: {}\n"},
		{name: "not YAML", metadata: "interface: [\n"},
		{name: "no file"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parent := t.TempDir()
			dir := filepath.Join(parent, "skill")
			writeFile(t, filepath.Join(dir, "assets", "small.png"), string(png))
			writeFile(t, filepath.Join(dir, "assets", "small.txt"), "text")
			if tc.outside {
				writeFile(t, filepath.Join(parent, "outside.png"), string(png))
			}
			if tc.metadata != "" {
				writeFile(t, filepath.Join(dir, "agents", "openai.yaml"), tc.metadata)
			}
			color, icon := Skill(dir)
			if color != tc.wantColor || icon != tc.wantIcon {
				t.Fatalf("Skill = %q, %q; want %q, %q", color, icon, tc.wantColor, tc.wantIcon)
			}
		})
	}
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}
