package mcpruntime

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/tarik02-org/agx/internal/auth"
	"github.com/tarik02-org/agx/internal/securefs"
)

type remoteSession struct {
	upstreamID string
	credential string
	headers    map[string]string
	active     int
	lastUsed   time.Time
}

func (e *Endpoint) deleteUpstream(upstreamID, credential string, headers map[string]string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, e.definition.URL, nil)
	if err != nil {
		return
	}
	req.Header.Set("Mcp-Session-Id", upstreamID)
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	if credential != "" {
		req.Header.Set("Authorization", "Bearer "+credential)
	}
	client := &http.Client{
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	if response, err := client.Do(req); err == nil {
		_ = response.Body.Close()
	}
}

func (e *Endpoint) serveRemote(w http.ResponseWriter, r *http.Request) {
	localID := r.Header.Get("Mcp-Session-Id")
	initial, sessionless, strip := false, false, false
	if localID == "" {
		var err error
		var method string
		if sessionless, method, err = sessionlessRequest(r); err != nil {
			http.Error(w, "cannot read request", http.StatusBadRequest)
			return
		}
		strip = e.stripsInstructions(r, method)
		if !sessionless {
			if _, err := initialRequest(r); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			initial = true
		}
	}
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		http.Error(w, "launch ended", http.StatusUnauthorized)
		return
	}
	// Sessionless requests go upstream as they are, each on its own, so they take no session slot.
	session := &remoteSession{}
	switch {
	case sessionless:
	case initial:
		idleStdio, idleRemote := e.takeIdleLocked()
		go e.release(idleStdio, idleRemote)
		if len(e.remoteSessions) >= maxSessions {
			e.mu.Unlock()
			http.Error(w, "too many sessions", http.StatusTooManyRequests)
			return
		}
		localID = securefs.Token()
		e.remoteSessions[localID] = session
	default:
		if session = e.remoteSessions[localID]; session == nil {
			e.mu.Unlock()
			http.Error(w, "session not found for this endpoint", http.StatusNotFound)
			return
		}
	}
	session.active++
	session.lastUsed = time.Now()
	upstreamID := session.upstreamID
	inputs := e.inputs
	e.mu.Unlock()
	defer func() {
		e.mu.Lock()
		session.active--
		session.lastUsed = time.Now()
		e.mu.Unlock()
	}()
	// current reports whether the session is still registered; callers hold e.mu.
	current := func() bool { return !e.closed && (sessionless || e.remoteSessions[localID] == session) }
	forget := func() {
		if e.remoteSessions[localID] == session {
			delete(e.remoteSessions, localID)
		}
	}

	target, _ := url.Parse(e.definition.URL)
	origin, _ := auth.Origin(e.definition.URL)
	// Values resolve per request like the bearer credential, so rotation applies without reconnecting.
	credential, headers, err := e.remoteCredentials(r.Context(), inputs, origin)
	if err != nil {
		e.mu.Lock()
		e.fail(err)
		if initial {
			forget()
		}
		e.mu.Unlock()
		switch {
		case errors.As(err, &needsAuth{}):
			http.Error(w, "upstream credential unavailable; see agx secret status", http.StatusUnauthorized)
		case errors.Is(err, auth.ErrRefreshFailed):
			http.Error(w, "upstream credential refresh failed; see agx launch show", http.StatusServiceUnavailable)
		case errors.Is(err, auth.ErrStoreUnavailable):
			http.Error(w, "upstream credential store unavailable; see agx launch show", http.StatusServiceUnavailable)
		default:
			http.Error(w, "upstream header unavailable; see agx launch show", http.StatusBadGateway)
		}
		return
	}
	secretID := e.definition.Auth.Secret
	secret := e.secrets[secretID]
	// A 401 for an OAuth token is answered by refreshing it once and resending the request, so
	// the body must be replayable; MCP POSTs are single JSON-RPC messages.
	refreshable := secret.Kind == "oauth" && credential != ""
	if refreshable && r.Body != nil && r.Body != http.NoBody {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "cannot read request", http.StatusBadRequest)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(data))
		r.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(data)), nil }
	}
	// refreshErr holds why a rejected token could not be renewed, for the 401's explanation.
	var refreshErr error
	transport := roundTripper(func(req *http.Request) (*http.Response, error) {
		resp, err := http.DefaultTransport.RoundTrip(req)
		if err != nil || resp.StatusCode != http.StatusUnauthorized || !refreshable {
			return resp, err
		}
		var renewed string
		renewed, refreshErr = e.auth.Refresh(req.Context(), secretID, secret, origin, credential)
		if refreshErr == nil {
			retry := req.Clone(req.Context())
			if req.GetBody != nil {
				// The buffered body above cannot fail to replay.
				retry.Body, _ = req.GetBody()
			}
			retry.Header.Set("Authorization", "Bearer "+renewed)
			_ = resp.Body.Close()
			credential = renewed
			return http.DefaultTransport.RoundTrip(retry)
		}
		return resp, nil
	})
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(e.ctx, cancel)
	defer stop()
	proxy := &httputil.ReverseProxy{
		Transport: transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			// SetURL appends the incoming launch path; the upstream is the configured URL itself.
			pr.Out.URL.Path, pr.Out.URL.RawPath, pr.Out.URL.RawQuery = target.Path, target.RawPath, target.RawQuery
			pr.Out.Host = target.Host
			pr.Out.Header.Del("Authorization")
			pr.Out.Header.Del("Proxy-Authorization")
			pr.Out.Header.Del("Cookie")
			pr.Out.Header.Del("Origin")
			pr.Out.Header.Del("Mcp-Session-Id")
			keepInstructions := r.Header.Get(KeepInstructionsHeader) != ""
			pr.Out.Header.Del(KeepInstructionsHeader)
			if e.instructionsDelivered.Load() || keepInstructions {
				pr.Out.Header.Set(FullInstructionsHeader, FullInstructionsValue)
			}
			if strip {
				// The transport then asks for compression itself and undoes it, so the result
				// can be rewritten.
				pr.Out.Header.Del("Accept-Encoding")
			}
			for name, value := range headers {
				pr.Out.Header.Set(name, value)
			}
			if credential != "" {
				pr.Out.Header.Set("Authorization", "Bearer "+credential)
			}
			if upstreamID != "" {
				pr.Out.Header.Set("Mcp-Session-Id", upstreamID)
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			resp.Header.Del("Set-Cookie")
			resp.Header.Del("Location")
			// Harness credentials never reach the upstream, so its challenge is agx's to answer.
			challenge := strings.Join(resp.Header.Values("WWW-Authenticate"), ", ")
			resp.Header.Del("WWW-Authenticate")
			var unauthorized error
			if resp.StatusCode == http.StatusUnauthorized {
				unauthorized = e.unauthorized(resp.Request.Context(), credential, challenge, refreshErr)
			}
			success := resp.StatusCode >= http.StatusOK && resp.StatusCode < http.StatusMultipleChoices
			if strip && success {
				if err := stripInstructions(resp); err != nil {
					return err
				}
			}
			e.mu.Lock()
			defer e.mu.Unlock()
			if !current() {
				// The session was closed while initialize was in flight; end the
				// upstream session it created so it is not leaked.
				if initial && success {
					if id := resp.Header.Get("Mcp-Session-Id"); id != "" {
						go e.deleteUpstream(id, credential, headers)
					}
				}
				if e.closed {
					return errEndpointClosed
				}
				return errSessionGone
			}
			if unauthorized != nil {
				if initial {
					forget()
				}
				e.fail(unauthorized)
				return unauthorized
			}
			switch {
			case sessionless:
				// A server without the sessionless revision rejects the request; the client
				// falls back to initialize as it would talking to the server directly.
				if success {
					e.setState("ready", "")
				}
				resp.Header.Del("Mcp-Session-Id")
				return nil
			case initial && success:
				session.upstreamID = resp.Header.Get("Mcp-Session-Id")
				session.credential, session.headers = credential, headers
				e.setState("ready", "")
			case initial:
				forget()
				e.fail(fmt.Errorf("upstream rejected initialization with HTTP %d", resp.StatusCode))
			case success:
				session.credential, session.headers = credential, headers
			case resp.StatusCode == http.StatusNotFound && upstreamID != "":
				// The upstream expired its session; the client must initialize again.
				forget()
			}
			if success {
				resp.Header.Set("Mcp-Session-Id", localID)
			} else {
				resp.Header.Del("Mcp-Session-Id")
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			switch {
			case errors.Is(err, errEndpointClosed):
				http.Error(w, "launch ended", http.StatusUnauthorized)
				return
			case errors.Is(err, errSessionGone):
				http.Error(w, "session not found for this endpoint", http.StatusNotFound)
				return
			case errors.As(err, &needsAuth{}):
				http.Error(w, err.Error(), http.StatusUnauthorized)
				return
			}
			e.mu.Lock()
			e.fail(errors.New("upstream MCP unavailable"))
			if initial {
				forget()
			}
			e.mu.Unlock()
			http.Error(w, "upstream MCP unavailable", http.StatusBadGateway)
		},
		FlushInterval: -1,
	}
	proxy.ServeHTTP(w, r.WithContext(ctx))
	if r.Method == http.MethodDelete {
		e.mu.Lock()
		forget()
		e.mu.Unlock()
	}
}

func (e *Endpoint) remoteCredentials(
	ctx context.Context,
	inputs map[string]string,
	origin string,
) (string, map[string]string, error) {
	credential := ""
	switch id := e.definition.Auth.Secret; {
	case e.definition.Auth.Env != "" || e.definition.Auth.File != "":
		value, err := e.resolve(ctx, "mcp "+string(e.id)+" auth", e.definition.Auth.Value, inputs)
		if err != nil {
			return "", nil, needsAuth{err}
		}
		credential = value
	case id != "":
		secret := e.secrets[id]
		value, err := e.auth.Value(ctx, id, secret, e.secrets, inputs, origin)
		switch {
		case err == nil:
			credential = value
		case secret.Implicit && errors.Is(err, auth.ErrNoCredential):
			// On-demand OAuth sends no credential until the server asks for a login.
		case errors.Is(err, auth.ErrRefreshFailed), errors.Is(err, auth.ErrStoreUnavailable):
			return "", nil, fmt.Errorf("mcp %s auth: %w", e.id, err)
		default:
			return "", nil, needsAuth{fmt.Errorf("mcp %s auth: %w", e.id, err)}
		}
	}
	headers := map[string]string{}
	for name, v := range e.definition.Headers {
		target := fmt.Sprintf("mcp %s header %s", e.id, name)
		value, err := e.resolve(ctx, target, v, inputs)
		if err != nil {
			return "", nil, err
		}
		if !validHeaderValue(value) {
			return "", nil, fmt.Errorf("%s: %s resolves to an invalid header value", target, v)
		}
		headers[name] = value
	}
	return credential, headers, nil
}

// unauthorized classifies an upstream 401 as needing authorization when the server has an auth
// secret. On-demand OAuth applies only once the server advertises OAuth discovery; otherwise,
// as for servers without auth, the 401 is an ordinary upstream failure and nil is returned.
func (e *Endpoint) unauthorized(ctx context.Context, credential, challenge string, refreshErr error) error {
	id := e.definition.Auth.Secret
	switch secret := e.secrets[id]; {
	case e.definition.Auth.Env != "" || e.definition.Auth.File != "":
		return needsAuth{fmt.Errorf("MCP server %s rejected the credential of %s", e.id, e.definition.Auth)}
	case id == "":
		return nil
	case secret.Kind != "oauth":
		return needsAuth{fmt.Errorf("MCP server %s rejected the credential of secret %s", e.id, id)}
	}
	secret := e.secrets[id]
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	err := e.auth.RequireLogin(ctx, id, secret, e.definition.URL, challenge)
	if err != nil && secret.Implicit && credential == "" {
		return nil
	}
	if credential == "" {
		return needsAuth{fmt.Errorf("MCP server %s requires login; run agx secret login %s", e.id, id)}
	}
	if refreshErr != nil {
		return needsAuth{fmt.Errorf("MCP server %s rejected its login: %w", e.id, refreshErr)}
	}
	return needsAuth{fmt.Errorf("MCP server %s rejected its login; run agx secret login %s", e.id, id)}
}

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// validHeaderValue follows RFC 9110 field values: no control characters except tab.
func validHeaderValue(value string) bool {
	for i := 0; i < len(value); i++ {
		if c := value[i]; c < ' ' && c != '\t' || c == 0x7f {
			return false
		}
	}
	return true
}
