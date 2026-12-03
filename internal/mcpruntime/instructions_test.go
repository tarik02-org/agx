package mcpruntime

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/tarik02-org/agx/internal/config"
)

func TestStripInstructionsAndFullHeader(t *testing.T) {
	for _, tc := range []struct {
		name        string
		contentType string
		body        string
	}{
		{
			name:        "json",
			contentType: "application/json",
			body:        `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","instructions":"secret rules","serverInfo":{"name":"hub"}}}`,
		},
		{
			name:        "sse",
			contentType: "text/event-stream",
			body:        "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-11-25\",\"instructions\":\"secret rules\",\"serverInfo\":{\"name\":\"hub\"}}}\n\n",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var sawFull, sawKeep string
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				sawFull = r.Header.Get(FullInstructionsHeader)
				sawKeep = r.Header.Get(KeepInstructionsHeader)
				w.Header().Set("Content-Type", tc.contentType)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer upstream.Close()

			e := New(t.Context(), "hub", config.MCPServer{
				Transport:    "http",
				URL:          upstream.URL,
				Auth:         config.MCPAuth{None: true},
				Instructions: config.MCPInstructions{Enabled: true},
			}, nil, nil, nil, nil, "")
			defer e.Close()

			post := func(keep bool) string {
				t.Helper()
				req := httptest.NewRequestWithContext(
					t.Context(),
					http.MethodPost,
					"/",
					bytes.NewBufferString(
						`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}`,
					),
				)
				req.Header.Set("Content-Type", "application/json")
				if keep {
					req.Header.Set(KeepInstructionsHeader, "1")
				}
				rec := httptest.NewRecorder()
				e.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
				}
				return rec.Body.String()
			}

			// Not delivered yet: harness gets instructions as-is and upstream sees no X-Agx-Instructions header.
			if got := post(false); !strings.Contains(got, "secret rules") {
				t.Fatalf("undelivered response stripped instructions: %s", got)
			}
			if sawFull != "" || sawKeep != "" {
				t.Fatalf("undelivered headers full=%q keep=%q", sawFull, sawKeep)
			}

			// agx's own fetch keeps instructions and asks upstream for full instructions, never forwarding KeepInstructionsHeader.
			if got := post(true); !strings.Contains(got, "secret rules") {
				t.Fatalf("keep fetch stripped instructions: %s", got)
			}
			if sawFull != FullInstructionsValue || sawKeep != "" {
				t.Fatalf("keep fetch headers full=%q keep=%q", sawFull, sawKeep)
			}

			// Once delivered: harness response has instructions stripped and upstream gets X-Agx-Instructions: full.
			e.SetInstructionsDelivered(true)
			if got := post(false); strings.Contains(got, "instructions") || !strings.Contains(got, `"name":"hub"`) {
				t.Fatalf("delivered response = %s", got)
			}
			if sawFull != FullInstructionsValue || sawKeep != "" {
				t.Fatalf("delivered headers full=%q keep=%q", sawFull, sawKeep)
			}
		})
	}
}
