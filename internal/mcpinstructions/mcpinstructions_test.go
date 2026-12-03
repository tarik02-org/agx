package mcpinstructions_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills/mcpskillstest"
)

func TestFetchSendsKeepInstructionsHeader(t *testing.T) {
	var sawKeep string
	server := mcpskillstest.New()
	server.NoExtension = true
	server.JSON = true
	server.SetInstructions("stand by")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && sawKeep == "" {
			sawKeep = r.Header.Get(mcpruntime.KeepInstructionsHeader)
		}
		server.ServeHTTP(w, r)
	}))
	defer upstream.Close()

	got, err := mcpinstructions.Fetch(t.Context(), upstream.Client(), upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	if got != "stand by" {
		t.Fatalf("Fetch = %q, want %q", got, "stand by")
	}
	if sawKeep != "1" {
		t.Fatalf("%s = %q, want 1", mcpruntime.KeepInstructionsHeader, sawKeep)
	}
}

func TestStoreSaveKeepsLastSuccessOnError(t *testing.T) {
	store := mcpinstructions.NewStore(t.TempDir())
	def := config.MCPServer{Transport: "http", URL: "https://hub.example/mcp"}
	now := time.Now().UTC().Truncate(time.Second)

	if _, err := store.Save("hub", def, "follow these rules", nil, false, now); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save("hub", def, "", errors.New("offline"), true, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	entry, ok := store.Load("hub", def)
	if !ok {
		t.Fatal("entry not loaded")
	}
	if entry.Instructions != "follow these rules" {
		t.Fatalf("Instructions = %q, want previous success preserved", entry.Instructions)
	}
	if entry.Error != "offline" || !entry.NeedsLogin {
		t.Fatalf("Error/NeedsLogin = %q/%v", entry.Error, entry.NeedsLogin)
	}
}

func TestWithAndDelivered(t *testing.T) {
	snapshot := &config.Snapshot{
		Config: &config.Config{
			MCP: map[config.ID]config.MCPServer{
				"hub": {
					Transport:    "http",
					URL:          "https://hub.example/mcp",
					Instructions: config.MCPInstructions{Enabled: true, Order: 100},
				},
				"empty": {
					Transport:    "http",
					URL:          "https://empty.example/mcp",
					Instructions: config.MCPInstructions{Enabled: true, Order: 200},
				},
			},
			Instructions: map[config.ID]config.Instructions{
				"local": {Text: "local rules", Order: 300},
			},
		},
		InstructionHashes: map[config.ID]string{
			"local": config.Digest("local rules"),
		},
		Resources: []config.Resource{
			{Kind: "instructions", ID: "hub/instructions"},
			{Kind: "instructions", ID: "empty/instructions"},
			{Kind: "instructions", ID: "local"},
		},
	}

	filled := mcpinstructions.With(snapshot, map[config.ID]mcpinstructions.Entry{
		"hub":   {Server: "hub", Instructions: "hub rules"},
		"empty": {Server: "empty", Instructions: ""},
	})
	delivered := mcpinstructions.Delivered(filled)
	if !delivered["hub"] || delivered["empty"] {
		t.Fatalf("Delivered = %+v", delivered)
	}
	content, err := filled.InstructionsContent()
	if err != nil {
		t.Fatal(err)
	}
	if string(content) != "hub rules\n\nlocal rules\n\n" {
		t.Fatalf("InstructionsContent = %q", content)
	}
}
