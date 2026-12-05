package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/oauth2"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/platform"
)

type Manager struct {
	resetMu sync.RWMutex
	mu      sync.Mutex
	// pending maps OAuth state to the current attempts.
	pending map[string]*Attempt
	// locks serialize refresh, login storage and logout per credential key.
	locks map[string]*sync.Mutex
	// required marks credential keys whose server asked for login; hints maps a normalized
	// server URL to the protected resource metadata URL its 401 challenge named.
	required map[string]bool
	hints    map[string]string
	// refused maps credential keys whose refresh token the authorization server refused, also
	// when retried with the credential read again from the store, to that refusal. Renewals on
	// use send the same refresh token again only after its backoff.
	refused map[string]refusal
	// unsaved holds refreshed credentials the store failed to take, by key. The server already
	// invalidated the stored refresh token, so they are used and written again on every use and
	// at Close until the store takes them.
	unsaved map[string]credential
	// unsavedRetry is when a use next writes an unsaved credential again, by key.
	unsavedRetry map[string]time.Time
	// known holds the credential last read from or written to the store, by key. Every request
	// through a credential reads the store, which other agx processes keep busy while harnesses
	// start; a read that keeps failing falls back to it instead of failing the request.
	known map[string]credential
	// renewals counts refreshes in flight, so Close can wait until they are stored; closed
	// refuses new ones.
	renewals sync.WaitGroup
	closed   bool
	// helpers keeps command secrets' values by credential key for helperTTL, since every launch
	// and MCP server start resolves them.
	helpers  map[string]helperValue
	callback string
	store    Store
}

// helperTTL is how long a command secret's value is reused before its command runs again.
const helperTTL = time.Minute

type refusal struct {
	reason string
	// token is the refused refresh token; a different stored one is tried at once.
	token   string
	retry   time.Time
	backoff time.Duration
}

// A refused refresh is retried on use after refusalBackoff, doubling up to maxRefusalBackoff.
const (
	refusalBackoff    = time.Minute
	maxRefusalBackoff = 30 * time.Minute
)

type helperValue struct {
	value   string
	expires time.Time
}

var (
	// ErrNoCredential reports that no OAuth credential is stored for a secret.
	ErrNoCredential = errors.New("no stored credential")
	// ErrRefreshFailed reports an OAuth refresh that failed for a reason a retry may outlast,
	// such as an unreachable authorization server; every other OAuth failure needs a login.
	ErrRefreshFailed = errors.New("refresh failed")
	// ErrStoreUnavailable reports a stored OAuth credential that could not be read, which a
	// retry may outlast; it does not mean the login is gone.
	ErrStoreUnavailable = errors.New("credential store unavailable")
)

type credential struct {
	Token    *oauth2.Token   `json:"token"`
	Endpoint oauth2.Endpoint `json:"endpoint"`
	ClientID string          `json:"client_id"`
	Origin   string          `json:"origin"`
}

type Status struct {
	ID      config.ID
	State   string
	Expires time.Time
	// Refreshable reports an OAuth login whose access token is renewed when it is next used
	// after Expires.
	Refreshable bool
	// Problem explains an unavailable state or a refused refresh; it never contains a secret
	// value.
	Problem string
}

// New returns a manager whose OAuth logins return to callback and whose stored secrets live in
// store.
func New(callback string, store Store) *Manager {
	return &Manager{
		store:        store,
		pending:      map[string]*Attempt{},
		locks:        map[string]*sync.Mutex{},
		required:     map[string]bool{},
		hints:        map[string]string{},
		refused:      map[string]refusal{},
		unsaved:      map[string]credential{},
		unsavedRetry: map[string]time.Time{},
		known:        map[string]credential{},
		helpers:      map[string]helperValue{},
		callback:     callback,
	}
}

// client makes every OAuth and discovery request; it does not follow redirects.
var client = &http.Client{
	Timeout:       20 * time.Second,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
}

// key names a secret's keychain item. It covers the definition, so editing a secret starts
// over, and the owner, so an inline secret never shares an item with a top-level one; whether
// OAuth is implicit or written as auth: oauth does not matter.
func key(id config.ID, s config.Secret) string {
	s.Source = config.Source{}
	s.Implicit = false
	return string(id) + ":" + config.Digest(s)
}

func (m *Manager) credentialLock(k string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	lock := m.locks[k]
	if lock == nil {
		lock = &sync.Mutex{}
		m.locks[k] = lock
	}
	return lock
}

// Value resolves secret s, named id. secrets resolves the !secret reference of a sops secret's
// age key, and inputs holds the caller's environment.
func (m *Manager) Value(
	ctx context.Context,
	id config.ID,
	s config.Secret,
	secrets map[config.ID]config.Secret,
	inputs map[string]string,
	origin string,
) (string, error) {
	env := func(name string) (string, bool) {
		value, ok := inputs[name]
		return value, ok
	}
	switch s.Kind {
	case "oauth":
		return m.oauthValue(ctx, id, s, origin)
	case "sops":
		return sopsValue(ctx, id, s, env, func(ref config.ID) (string, error) {
			return m.Value(ctx, ref, secrets[ref], secrets, inputs, "")
		})
	case "command":
		return m.helperValue(ctx, id, s)
	}
	return LocalValue(ctx, m.store, id, s, secrets, env)
}

func (m *Manager) helperValue(ctx context.Context, id config.ID, s config.Secret) (string, error) {
	k := key(id, s)
	m.mu.Lock()
	cached, ok := m.helpers[k]
	m.mu.Unlock()
	if ok && time.Now().Before(cached.expires) {
		return cached.value, nil
	}
	value, err := runHelper(ctx, id, s.Command)
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for k, v := range m.helpers {
		if !now.Before(v.expires) {
			delete(m.helpers, k)
		}
	}
	m.helpers[k] = helperValue{value: value, expires: now.Add(helperTTL)}
	return value, nil
}

// ForgetHelpers drops the command secrets' values, so that their commands run again.
func (m *Manager) ForgetHelpers() {
	m.mu.Lock()
	defer m.mu.Unlock()
	clear(m.helpers)
}

// LocalValue resolves secrets that need no daemon state, for commands that run without the
// daemon. secrets resolves the !secret reference of a sops secret's age key, and env looks up
// the caller's environment.
func LocalValue(
	ctx context.Context,
	store Store,
	id config.ID,
	s config.Secret,
	secrets map[config.ID]config.Secret,
	env func(string) (string, bool),
) (string, error) {
	switch s.Kind {
	case "command":
		return runHelper(ctx, id, s.Command)
	case "sops":
		return sopsValue(ctx, id, s, env, func(ref config.ID) (string, error) {
			return LocalValue(ctx, store, ref, secrets[ref], secrets, env)
		})
	case "keychain":
		value, err := store.Get(key(id, s))
		if errors.Is(err, ErrNotStored) {
			return "", fmt.Errorf("keychain secret %s is not stored; store it with agx secret set %s", id, id)
		} else if err != nil {
			return "", fmt.Errorf("keychain secret %s: %w", id, err)
		}
		return value, nil
	case "oauth":
		return "", fmt.Errorf("OAuth secret %s authenticates only HTTP MCP servers", id)
	}
	return "", fmt.Errorf("secret %s has unsupported kind %q", id, s.Kind)
}

func runHelper(ctx context.Context, id config.ID, command []string) (string, error) {
	out, _, err := runBounded(ctx, command, SystemEnvironment(), "")
	switch {
	case errors.Is(err, errOutputLimit):
		return "", fmt.Errorf("credential helper output failed or exceeded 1 MiB")
	case err != nil:
		return "", fmt.Errorf("credential helper for %s failed", id)
	}
	value := strings.TrimSpace(string(out))
	if value == "" {
		return "", fmt.Errorf("credential helper for %s returned no credential", id)
	}
	return value, nil
}

var errOutputLimit = errors.New("output failed or exceeded 1 MiB")

// runBounded runs a credential process for at most 20 seconds, keeping up to 1 MiB of stdout
// and the start of stderr; it kills the process and its descendants when either bound is hit.
func runBounded(ctx context.Context, command, env []string, dir string) ([]byte, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	cmd.Env = env
	cmd.Dir = dir
	stderr := &limitedBuffer{limit: 16 * 1024}
	cmd.Stderr = stderr
	// A descendant holding stderr open must not keep Wait from returning.
	cmd.WaitDelay = time.Second
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, err
	}
	group, err := platform.Start(cmd)
	if err != nil {
		_ = stdout.Close()
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, group.Kill)
	defer stop()
	out, readErr := io.ReadAll(io.LimitReader(stdout, 1024*1024+1))
	if readErr != nil || len(out) > 1024*1024 {
		group.Kill()
		_ = group.Wait()
		return nil, stderr.Bytes(), errOutputLimit
	}
	if err := group.Wait(); err != nil {
		if ctx.Err() != nil {
			return nil, stderr.Bytes(), fmt.Errorf("timed out: %w", ctx.Err())
		}
		return nil, stderr.Bytes(), err
	}
	return out, stderr.Bytes(), nil
}

// limitedBuffer keeps the first limit bytes written and discards the rest without failing the
// writer, so a chatty process is not killed by a closed pipe.
type limitedBuffer struct {
	mu    sync.Mutex
	limit int
	data  []byte
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if room := b.limit - len(b.data); room > 0 {
		b.data = append(b.data, p[:min(room, len(p))]...)
	}
	return len(p), nil
}

func (b *limitedBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.Clone(b.data)
}

func (m *Manager) oauthValue(ctx context.Context, id config.ID, a config.Secret, origin string) (string, error) {
	return m.oauthToken(ctx, id, a, origin, "")
}

// Refresh renews the access token after the server rejected it as rejected, whatever its
// recorded expiry: servers revoke tokens early, and a token response without expires_in never
// expires on its own. A stored token that already differs from rejected, renewed by a concurrent
// request or a new login, is returned without refreshing again.
func (m *Manager) Refresh(ctx context.Context, id config.ID, a config.Secret, origin, rejected string) (string, error) {
	if a.Kind != "oauth" {
		return "", fmt.Errorf("secret %s uses %s, not OAuth", id, a.Kind)
	}
	return m.oauthToken(ctx, id, a, origin, rejected)
}

// oauthToken returns the stored access token, refreshing it when it expired or equals rejected.
func (m *Manager) oauthToken(
	ctx context.Context,
	id config.ID,
	a config.Secret,
	origin, rejected string,
) (string, error) {
	k := key(id, a)
	m.resetMu.RLock()
	defer m.resetMu.RUnlock()
	lock := m.credentialLock(k)
	lock.Lock()
	defer lock.Unlock()

	saved, err := m.stored(k, id)
	if err != nil {
		return "", err
	}
	if saved.Origin != origin {
		return "", fmt.Errorf("secret %s is logged in to another server origin; run agx secret login %s", id, id)
	}
	if saved.Token.Valid() && (rejected == "" || saved.Token.AccessToken != rejected) {
		return saved.Token.AccessToken, nil
	}
	if saved.Token.RefreshToken == "" {
		return "", fmt.Errorf("secret %s expired and has no refresh token; run agx secret login %s", id, id)
	}
	m.mu.Lock()
	refused, wasRefused := m.refused[k]
	m.mu.Unlock()
	if wasRefused && refused.token == saved.Token.RefreshToken && time.Now().Before(refused.retry) {
		return "", fmt.Errorf("secret %s cannot be refreshed: %s; run agx secret login %s", id, refused.reason, id)
	}
	token, err := m.renew(ctx, k, id, saved)
	if err != nil {
		return "", err
	}
	return token.AccessToken, nil
}

// Rotate renews OAuth secret a, named id, with its refresh token now, whether or not its access
// token expired, and returns the new token's expiry, zero when the server did not say. Unlike a
// renewal on use, it tries a refresh token the server refused before, in case it accepts it now.
func (m *Manager) Rotate(ctx context.Context, id config.ID, a config.Secret) (time.Time, error) {
	if a.Kind != "oauth" {
		return time.Time{}, fmt.Errorf("secret %s uses %s; only OAuth logins can be rotated", id, a.Kind)
	}
	k := key(id, a)
	m.resetMu.RLock()
	defer m.resetMu.RUnlock()
	lock := m.credentialLock(k)
	lock.Lock()
	defer lock.Unlock()

	saved, err := m.stored(k, id)
	if err != nil {
		return time.Time{}, err
	}
	if saved.Token.RefreshToken == "" {
		return time.Time{}, fmt.Errorf("secret %s has no refresh token; run agx secret login %s", id, id)
	}
	token, err := m.renew(ctx, k, id, saved)
	if err != nil {
		return time.Time{}, err
	}
	return token.Expiry, nil
}

// stored reads the OAuth credential under key k, preferring one the store failed to take and
// writing it again; callers hold its lock.
func (m *Manager) stored(k string, id config.ID) (credential, error) {
	m.mu.Lock()
	pending, ok := m.unsaved[k]
	retry := ok && !time.Now().Before(m.unsavedRetry[k])
	if retry {
		m.unsavedRetry[k] = time.Now().Add(unsavedRetryInterval)
	}
	m.mu.Unlock()
	if ok {
		// Every request through the credential reads it, so a store that keeps failing is
		// asked once in a while, not each time.
		if retry {
			_ = m.persist(k, pending, 1)
		}
		return pending, nil
	}
	var data string
	var err error
	for attempt := range storeReadAttempts {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * 100 * time.Millisecond)
		}
		if data, err = m.store.Get(k); err == nil || errors.Is(err, ErrNotStored) {
			break
		}
	}
	if errors.Is(err, ErrNotStored) {
		m.mu.Lock()
		delete(m.known, k)
		m.mu.Unlock()
		return credential{}, fmt.Errorf("secret %s needs login; run agx secret login %s: %w", id, id, ErrNoCredential)
	}
	if err != nil {
		m.mu.Lock()
		known, ok := m.known[k]
		m.mu.Unlock()
		if ok {
			slog.Warn("cannot read a stored OAuth credential; using the one read last", "secret", id, "error", err)
			return known, nil
		}
		slog.Warn("cannot read a stored OAuth credential", "secret", id, "error", err)
		return credential{}, fmt.Errorf("secret %s: %w: %w", id, ErrStoreUnavailable, err)
	}
	var saved credential
	if err := json.Unmarshal([]byte(data), &saved); err != nil || saved.Token == nil {
		return credential{}, fmt.Errorf("invalid stored OAuth credential for %s", id)
	}
	m.mu.Lock()
	m.known[k] = saved
	m.mu.Unlock()
	return saved, nil
}

// storeReadAttempts bounds the reads of a stored OAuth credential per use, spaced like persist's
// writes.
const storeReadAttempts = 3

// unsavedRetryInterval spaces the writes, on use, of a credential the store failed to take.
const unsavedRetryInterval = 30 * time.Second

// RefreshTimeout bounds an OAuth refresh, which no caller can cancel.
const RefreshTimeout = 30 * time.Second

// renew refreshes saved and stores the result under key k; callers hold the credential's lock.
// A refused refresh is recorded, so renewals on use back off before sending it again.
func (m *Manager) renew(ctx context.Context, k string, id config.ID, saved credential) (*oauth2.Token, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, fmt.Errorf("secret %s: %w: the daemon is stopping", id, ErrRefreshFailed)
	}
	m.renewals.Add(1)
	m.mu.Unlock()
	defer m.renewals.Done()
	// Authorization servers that rotate refresh tokens invalidate the one sent as soon as they
	// answer, so a refresh cut off by its caller, such as a harness cancelling its MCP request,
	// would lose the only valid refresh token. It finishes and is stored whatever the caller does.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), RefreshTimeout)
	defer cancel()
	// Daemons of other configurations share the store. Two sending one refresh token would
	// leave the slower without a login, and a server that detects reuse revokes both.
	if shared, ok := m.store.(Locker); ok {
		if unlock, err := shared.Lock(k); err != nil {
			slog.Warn("cannot lock an OAuth credential for its refresh", "secret", id, "error", err)
		} else {
			defer unlock()
			if fresh, err := m.stored(k, id); err == nil && fresh.Token.RefreshToken != saved.Token.RefreshToken {
				if fresh.Token.Valid() {
					return fresh.Token, nil
				}
				if fresh.Token.RefreshToken != "" {
					saved = fresh
				}
			}
		}
	}
	token, refused, err := m.refresh(ctx, id, saved)
	if refused {
		// Another path may have renewed the credential meanwhile; only a refusal of the stored
		// one means the login is gone.
		if fresh, readErr := m.stored(k, id); readErr == nil && fresh.Token.RefreshToken != "" {
			saved = fresh
			token, refused, err = m.refresh(ctx, id, saved)
		}
	}
	if err != nil {
		if !refused {
			return nil, fmt.Errorf("secret %s: %w: %w", id, ErrRefreshFailed, err)
		}
		m.mu.Lock()
		backoff := refusalBackoff
		if previous, ok := m.refused[k]; ok && previous.token == saved.Token.RefreshToken {
			backoff = min(2*previous.backoff, maxRefusalBackoff)
		}
		m.refused[k] = refusal{
			reason:  err.Error(),
			token:   saved.Token.RefreshToken,
			retry:   time.Now().Add(backoff),
			backoff: backoff,
		}
		m.mu.Unlock()
		slog.Warn("OAuth login needs renewal", "secret", id, "error", err, "retry_in", backoff)
		return nil, fmt.Errorf("secret %s cannot be refreshed: %w; run agx secret login %s", id, err, id)
	}
	saved.Token = token
	m.mu.Lock()
	delete(m.refused, k)
	m.mu.Unlock()
	// A failed write keeps the credential in unsaved; the token is usable meanwhile.
	_ = m.persist(k, saved, 3)
	return token, nil
}

// persist stores c under key k, trying up to attempts times; when the store does not take it, c
// stays in unsaved, so it is written again later.
func (m *Manager) persist(k string, c credential, attempts int) error {
	data, err := json.Marshal(c)
	if err != nil {
		return err
	}
	for attempt := range attempts {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * 100 * time.Millisecond)
		}
		if err = m.store.Set(k, string(data)); err == nil {
			break
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.unsaved[k] = c
		slog.Error("cannot store a refreshed OAuth credential; keeping it in memory", "key", k, "error", err)
		return err
	}
	delete(m.unsaved, k)
	delete(m.unsavedRetry, k)
	m.known[k] = c
	return nil
}

// Close refuses new refreshes, waits until those in flight are stored, and writes the
// credentials the store failed to take, until ctx ends.
func (m *Manager) Close(ctx context.Context) error {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	done := make(chan struct{})
	go func() {
		m.renewals.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		return errors.New("OAuth refreshes still in flight; their credentials may be lost")
	}
	m.mu.Lock()
	keys := slices.Collect(maps.Keys(m.unsaved))
	m.mu.Unlock()
	var errs []error
	for _, k := range keys {
		lock := m.credentialLock(k)
		lock.Lock()
		m.mu.Lock()
		c, ok := m.unsaved[k]
		m.mu.Unlock()
		if ok {
			if err := m.persist(k, c, 3); err != nil {
				errs = append(errs, fmt.Errorf("a refreshed OAuth credential was not stored: %w", err))
			}
		}
		lock.Unlock()
	}
	return errors.Join(errs...)
}

// refresh reports whether the server refused the refresh token, as opposed to failing in a way
// a retry may outlast. It logs failures with what explains them, never a token.
func (m *Manager) refresh(ctx context.Context, id config.ID, saved credential) (*oauth2.Token, bool, error) {
	if err := secureURL(saved.Endpoint.TokenURL); err != nil {
		return nil, true, err
	}
	started := time.Now()
	ctx = context.WithValue(ctx, oauth2.HTTPClient, client)
	cfg := oauth2.Config{ClientID: saved.ClientID, Endpoint: saved.Endpoint}
	// Rotate and early server rejection force a refresh even before the saved expiry.
	token := *saved.Token
	token.Expiry = time.Now().Add(-time.Hour)
	refreshed, err := cfg.TokenSource(ctx, &token).Token()
	elapsed := time.Since(started)
	if err == nil {
		slog.Info("OAuth token refreshed", "secret", id, "elapsed", elapsed, "expires", refreshed.Expiry)
		return refreshed, false, nil
	}
	var failure *oauth2.RetrieveError
	if errors.As(err, &failure) {
		status := failure.Response.StatusCode
		slog.Warn(
			"OAuth refresh failed",
			"secret", id,
			"token_endpoint", saved.Endpoint.TokenURL,
			"status", status,
			"error_code", failure.ErrorCode,
			"error_description", failure.ErrorDescription,
			"elapsed", elapsed,
		)
		message := fmt.Sprintf("token endpoint returned HTTP %d", status)
		if failure.ErrorCode != "" {
			message += fmt.Sprintf(" (%q)", failure.ErrorCode)
		}
		return nil, status == http.StatusBadRequest || status == http.StatusUnauthorized, errors.New(message)
	}
	// The server may have rotated the refresh token before the answer was lost.
	slog.Warn(
		"OAuth refresh got no answer",
		"secret", id,
		"token_endpoint", saved.Endpoint.TokenURL,
		"elapsed", elapsed,
		"error", err,
	)
	return nil, false, fmt.Errorf("cannot reach the token endpoint: %w", err)
}

func (m *Manager) Set(id config.ID, a config.Secret, secret []byte) error {
	if a.Kind == "sops" {
		return fmt.Errorf("secret %s is encrypted in %s; edit it with sops %s", id, a.File, a.File)
	}
	if a.Kind != "keychain" {
		return fmt.Errorf("secret %s is not keychain-backed; only keychain secrets can be set", id)
	}
	if len(secret) > 1024*1024 {
		return fmt.Errorf("secret must contain 1 to 1048576 bytes")
	}
	value := strings.TrimRight(string(secret), "\r\n")
	if strings.TrimSpace(value) == "" {
		return fmt.Errorf("secret must not be empty")
	}
	k := key(id, a)
	m.resetMu.RLock()
	defer m.resetMu.RUnlock()
	lock := m.credentialLock(k)
	lock.Lock()
	defer lock.Unlock()
	if err := m.store.Set(k, value); err != nil {
		return fmt.Errorf("secret %s was not stored: %w", id, err)
	}
	return nil
}

func (m *Manager) Logout(id config.ID, a config.Secret) error {
	if a.Kind != "keychain" && a.Kind != "oauth" {
		return fmt.Errorf("secret %s uses %s and has no stored credential to remove", id, a.Kind)
	}
	k := key(id, a)
	m.resetMu.RLock()
	defer m.resetMu.RUnlock()
	lock := m.credentialLock(k)
	lock.Lock()
	defer lock.Unlock()
	m.mu.Lock()
	delete(m.refused, k)
	delete(m.unsaved, k)
	delete(m.known, k)
	for _, p := range m.pending {
		if p.SecretID == id {
			m.finishLocked(p, errors.New("logged out while authorizing"))
		}
	}
	m.mu.Unlock()
	if err := m.store.Delete(k); err != nil {
		return fmt.Errorf("secret %s was not removed: %w", id, err)
	}
	return nil
}

// Reset logs out all stored credentials, including definitions no longer configured.
func (m *Manager) Reset() error {
	m.resetMu.Lock()
	defer m.resetMu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.pending {
		m.finishLocked(p, errors.New("logged out while authorizing"))
	}
	clear(m.refused)
	clear(m.unsaved)
	clear(m.known)
	clear(m.required)
	return m.store.Reset()
}

// Status reports whether secret a, named id, is usable; secrets resolves the !secret reference
// of a sops secret's age key.
func (m *Manager) Status(id config.ID, a config.Secret, secrets map[config.ID]config.Secret) Status {
	s := Status{ID: id, State: "unconfigured"}
	k := key(id, a)
	m.mu.Lock()
	m.expireLocked(time.Now())
	for _, p := range m.pending {
		if p.SecretID != id {
			continue
		}
		if key(id, p.definition) != k {
			m.finishLocked(p, errors.New("the secret's configuration changed; run the login again"))
			continue
		}
		s.State = "pending"
		s.Expires = p.Expires
		m.mu.Unlock()
		return s
	}
	required := m.required[k]
	refused, wasRefused := m.refused[k]
	m.mu.Unlock()
	switch a.Kind {
	case "command":
		s.State = "ready"
	case "sops":
		// An age key from the caller's environment exists only at launch.
		if config.Variable(secrets, a.AgeKey) != "" {
			s.State = "unconfigured"
			break
		}
		// Decrypting proves the key is available; the cache makes repeated checks cheap.
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err := m.Value(ctx, id, a, secrets, nil, ""); err != nil {
			s.State = "unavailable"
			s.Problem = err.Error()
		} else {
			s.State = "ready"
		}
	case "keychain", "oauth":
		data, err := m.store.Get(k)
		switch {
		case errors.Is(err, ErrNotStored) && a.Implicit && !required:
			// On-demand OAuth needs no login until its server asks for one.
		case errors.Is(err, ErrNotStored):
			s.State = "needs_login"
		case err != nil:
			s.State = "unavailable"
			s.Problem = err.Error()
		default:
			s.State = "ready"
			if a.Kind == "oauth" {
				var c credential
				if json.Unmarshal([]byte(data), &c) != nil || c.Token == nil {
					s.State = "unavailable"
				} else {
					s.Expires = c.Token.Expiry
					s.Refreshable = c.Token.RefreshToken != ""
					if !c.Token.Valid() && c.Token.RefreshToken == "" {
						s.State = "needs_login"
					}
					// A refresh token stored since the refusal, by a login or another daemon, is not
					// the refused one.
					if wasRefused && c.Token.RefreshToken == refused.token {
						s.State = "needs_login"
						s.Problem = "secret " + string(id) + " cannot be refreshed: " + refused.reason
					}
				}
			}
		}
	}
	return s
}

func getJSON(ctx context.Context, endpoint string, out any) error {
	if err := secureURL(endpoint); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("discovery request failed")
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("discovery returned HTTP %d", resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 1024*1024)).Decode(out)
}

func Origin(value string) (string, error) {
	u, err := url.Parse(value)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("invalid server URL")
	}
	return strings.ToLower(u.Scheme + "://" + u.Host), nil
}

func secureURL(value string) error {
	u, err := url.Parse(value)
	if err != nil || u.Host == "" || u.User != nil {
		return fmt.Errorf("invalid OAuth URL")
	}
	if u.Scheme == "https" || u.Scheme == "http" && loopback(u.Hostname()) {
		return nil
	}
	return fmt.Errorf("OAuth endpoints must use https, or http on a loopback address")
}

func loopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

func SystemEnvironment() []string {
	env := []string{}
	for _, name := range []string{
		"PATH", "HOME", "USERPROFILE", "SystemRoot", "COMSPEC", "PATHEXT",
		"TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR",
	} {
		if value, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+value)
		}
	}
	return env
}
