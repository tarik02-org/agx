package promptcapture

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// claudeEnvironment is what a capture sets for Claude Code, over the launch's environment: its
// API at the stub, reached without a proxy, a dummy key, and a configuration directory of its
// own, so it reads none of the user's memory, settings or credentials.
var claudeEnvironment = []string{
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR", "DISABLE_TELEMETRY", "DISABLE_AUTOUPDATER",
	"ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
	"CLAUDE_CODE_USE_FOUNDRY",
}

// Claude runs Claude Code once, printing to a local stub of its API that records the first
// messages request and refuses it, and returns the main block of that request's system prompt:
// the one --system-prompt-file replaces, without the billing header and identity line before
// it. --exclude-dynamic-system-prompt-sections keeps the machine-specific sections, such as
// the memory path, out of it. model is the launch's --model, "" for Claude Code's default.
func Claude(ctx context.Context, run Run, model string) (Captured, error) {
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	requests := make(chan []byte, 1)
	var once sync.Once
	stub := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/v1/messages") {
				if body, err := readBody(r); err == nil {
					once.Do(func() { requests <- body })
				}
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(
				w,
				`{"type":"error","error":{"type":"invalid_request_error","message":"capture"}}`,
			)
		}),
	}
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		return Captured{}, err
	}
	go func() { _ = stub.Serve(listener) }()
	defer func() { _ = stub.Close() }()
	home, err := os.MkdirTemp("", "agx-claude-capture-")
	if err != nil {
		return Captured{}, err
	}
	defer func() { _ = os.RemoveAll(home) }()
	cwd, err := os.MkdirTemp("", "agx-claude-capture-cwd-")
	if err != nil {
		return Captured{}, err
	}
	defer func() { _ = os.RemoveAll(cwd) }()
	args := []string{"-p", "hi", "--exclude-dynamic-system-prompt-sections"}
	if model != "" && model != DefaultModel {
		args = append(args, "--model", model)
	}
	cmd := exec.CommandContext(ctx, run.Executable, args...)
	cmd.Dir = cwd
	cmd.Env = append(without(run.Env, claudeEnvironment),
		"ANTHROPIC_BASE_URL=http://"+listener.Addr().String(),
		"ANTHROPIC_API_KEY=dummy",
		"CLAUDE_CONFIG_DIR="+home,
		"DISABLE_TELEMETRY=1",
		"DISABLE_AUTOUPDATER=1",
		// The stub is local: a proxy would only stall the request.
		"NO_PROXY=127.0.0.1,localhost,::1",
		"no_proxy=127.0.0.1,localhost,::1",
	)
	cmd.Stdin = nil
	var stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = io.Discard, &stderr
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		return Captured{}, err
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	var body []byte
	select {
	case body = <-requests:
		// Claude Code gives up on the refused request by itself; it need not finish.
		cancel()
		<-exited
	case err := <-exited:
		select {
		case body = <-requests:
		default:
			if err == nil {
				err = errors.New("it exited without asking the API")
			}
			return Captured{}, fmt.Errorf("claude sent no request: %w: %s", err, firstLine(stderr.String()))
		}
	case <-ctx.Done():
		<-exited
		return Captured{}, fmt.Errorf("claude sent no request within %v", Timeout)
	}
	return ClaudeRequest(body)
}

// ClaudeRequest reads the main block of the system prompt of a messages request, and its model.
func ClaudeRequest(body []byte) (Captured, error) {
	var request struct {
		Model  string          `json:"model"`
		System json.RawMessage `json:"system"`
	}
	if err := json.Unmarshal(body, &request); err != nil {
		return Captured{}, fmt.Errorf("claude request: %w", err)
	}
	var text string
	if json.Unmarshal(request.System, &text) == nil && text != "" {
		return Captured{Sent: request.Model, Text: text}, nil
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(request.System, &blocks); err != nil {
		return Captured{}, errors.New("claude request: system is neither text nor blocks")
	}
	texts := []string{}
	for _, b := range blocks {
		if b.Type == "text" && !strings.HasPrefix(b.Text, "x-anthropic-billing-header:") {
			texts = append(texts, b.Text)
		}
	}
	// The identity line ("You are Claude Code, ...") precedes the main prompt in a block of its own.
	if len(texts) > 1 && !strings.Contains(strings.TrimSpace(texts[0]), "\n") {
		texts = texts[1:]
	}
	if len(texts) == 0 || strings.TrimSpace(texts[0]) == "" {
		return Captured{}, errors.New("claude request: no system prompt")
	}
	return Captured{Sent: request.Model, Text: texts[0]}, nil
}

func readBody(r *http.Request) ([]byte, error) {
	reader := io.LimitReader(r.Body, 16<<20)
	if r.Header.Get("Content-Encoding") == "gzip" {
		gz, err := gzip.NewReader(reader)
		if err != nil {
			return nil, err
		}
		defer func() { _ = gz.Close() }()
		reader = gz
	}
	return io.ReadAll(reader)
}

// without is env without the variables names.
func without(env []string, names []string) []string {
	if env == nil {
		env = os.Environ()
	}
	out := []string{}
	for _, pair := range env {
		name, _, _ := strings.Cut(pair, "=")
		drop := false
		for _, n := range names {
			if strings.EqualFold(name, n) {
				drop = true
				break
			}
		}
		if !drop {
			out = append(out, pair)
		}
	}
	return out
}
