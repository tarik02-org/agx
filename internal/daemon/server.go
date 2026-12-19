package daemon

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"connectrpc.com/connect"
	"github.com/gofrs/flock"

	v1 "github.com/tarik02-org/agx/gen/agx/v1"
	"github.com/tarik02-org/agx/gen/agx/v1/agxv1connect"
	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/auth"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/configstore"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/daemon/daemonstate"
	"github.com/tarik02-org/agx/internal/daemon/icons"
	"github.com/tarik02-org/agx/internal/daemon/mcpclient"
	"github.com/tarik02-org/agx/internal/daemon/mcpserved"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/platform"
	"github.com/tarik02-org/agx/internal/secretstore"
	"github.com/tarik02-org/agx/internal/securefs"
	"github.com/tarik02-org/agx/internal/sessionprovider"
	"github.com/tarik02-org/agx/internal/sessionstore"
	"github.com/tarik02-org/agx/internal/storage"
)

// historyRetention keeps ended launches around for status inspection.
const historyRetention = time.Hour

// ErrRestart reports a graceful restart requested from an external service manager.
var ErrRestart = errors.New("external daemon restart requested")

// verifier hashes a launch credential, so the daemon never holds one it could leak.
func verifier(value string) [32]byte { return sha256.Sum256([]byte(value)) }

func matches(hash [32]byte, value string) bool { return hash == verifier(value) }

type launch struct {
	// view.ExpiresAt shows expires, which alone decides expiry: it holds a monotonic clock
	// reading, so that a wall clock jump expires no lease early or late.
	view      *v1.Launch
	expires   time.Time
	grant     [32]byte
	lifecycle [32]byte
	ctx       context.Context
	cancel    context.CancelFunc
	endpoints map[config.ID]*mcpruntime.Endpoint
	snapshot  *config.Snapshot
	// attachments are MCP servers attached to this launch alone; attachMu serializes changing them.
	attachments map[config.ID]*attachment
	attachMu    sync.Mutex
	// agx is the launch's agx MCP server, made on its first request.
	agx     http.Handler
	agxOnce sync.Once
	// target is the harness process a launch started; its thread launches share it.
	target adapters.Target
	// settings are the definition's native settings the process runs with, the caller's layered over
	// them; its thread launches share them.
	settings map[string]any
	ended    time.Time
	created  time.Time
	// lease is how long a renewal extends the launch.
	lease time.Duration
	// threadServer marks a harness process serving many threads; its launch has no endpoints.
	threadServer bool
	// wrapperPID and harnessPID are the processes the last renewal reported, for telling why the
	// lease ran out; zero when unknown.
	wrapperPID, harnessPID int
	// inputs are the environment inputs its MCP servers read, kept so that servers its directory
	// selects later get theirs.
	inputs map[string]string
	// mcpDirectory is where a resource lease's MCP servers run; a process launch's run in its
	// directory.
	mcpDirectory string
	// resources is what a resource lease provides now and revision identifies it, "invalid" while
	// its configuration cannot be resolved.
	resources *v1.LeaseResources
	revision  string
}

type Server struct {
	mu sync.Mutex
	// prompts runs one capture or push of a captured default prompt at a time per key.
	prompts   singleflight.Group
	reloadMu  sync.Mutex
	paths     platform.Paths
	adapters  adapters.Registry
	builtins  config.Builtins
	config    *config.Config
	configErr error
	inputs    *config.Inputs
	discovery control.Discovery
	manager   *auth.Manager
	launches  map[string]*launch
	ctx       context.Context
	cancel    context.CancelFunc
	stop      chan struct{}
	// forced is set by a stop that revokes active launches instead of keeping them.
	forced bool
	// restart requests the service manager's on-failure restart exit status.
	restart bool
	// revoked maps launches revoked within daemonstate.RevokedRetention, by this daemon or one
	// before it, to when; their wrappers cannot attach them again.
	revoked map[string]time.Time
	// attachMu serializes AttachLaunch.
	attachMu sync.Mutex
	// grace, when set by a stop, replaces control.ShutdownGrace.
	grace time.Duration
	drain *drain
	// stopped is set once a stopping daemon collected its launches; new launches are refused
	// from then on, for their callers to retry with the next daemon.
	stopped bool
	// installs counts package installations running off their requests; none starts once
	// installsClosed is set, so that waiting for them is final.
	installs       sync.WaitGroup
	installsClosed bool
	port           int
	// reconcileMu serializes bringing launches to their directories' configuration.
	reconcileMu sync.Mutex
	// edited wakes the reconciler when an edit is committed through this daemon.
	edited notifier
	// served gives launches what their MCP servers serve agx.
	served *mcpserved.Fetcher
	// changed wakes runtime watchers when launches or their MCP servers change.
	changed *notifier
	// clients pools the daemon's own MCP client sessions for ListTools and CallTool.
	clients *mcpclient.Pool
	// state and cache are the databases, open for the daemon's lifetime.
	state, cache *sql.DB
	sessions     *sessionstore.Catalog
	providers    *sessionprovider.Catalog
	// shared runs the stdio MCP servers launches share.
	shared *mcpruntime.Shared
	// editMu serializes planning and applying configuration changes, so an apply checks and
	// writes what no other apply is writing.
	editMu sync.Mutex
	// previews holds the Git sources PreviewSource fetched.
	previews previews
	// icons remembers the icons MCP servers declared, for the web UI.
	icons *icons.Store
	// resolved keeps the snapshots resolve requests returned, for preparing the launch that
	// follows each without resolving, and hashing local skills, again; s.mu guards it.
	resolved map[resolveKey]resolvedSnapshot
}

// Serve runs the daemon until stop closes or a stop request arrives, then shuts down gracefully:
// it takes no new launches or MCP sessions, lets requests in flight finish for the grace period,
// and lets its MCP servers exit. When ctx ends, it shuts down at once. Unless the stop forces,
// wrappers attach their launches to the next daemon. builtins must describe the adapters in
// registry.
func Serve(
	ctx context.Context,
	stop <-chan struct{},
	paths platform.Paths,
	registry adapters.Registry,
	builtins config.Builtins,
) error {
	if err := securefs.EnsureDir(paths.Runtime); err != nil {
		return err
	}
	lock := flock.New(filepath.Join(paths.Runtime, "daemon.lock"))
	discoveryPath := filepath.Join(paths.Runtime, "daemon.json")
	// Commands take the lock for a moment to learn whether a daemon holds it, so a held lock is
	// tried again for a while. Discovery means a daemon holds it, serving or replacing a crashed
	// one; waiting longer would only let this one take over once that daemon stops.
	deadline := time.Now().Add(2 * time.Second)
	for {
		ok, err := lock.TryLock()
		if err != nil {
			return err
		}
		if ok {
			break
		}
		if _, err := os.Stat(discoveryPath); err == nil || time.Now().After(deadline) {
			return fmt.Errorf("daemon is already running")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
	defer func() { _ = lock.Unlock() }()
	// Discovery goes last, after the databases closed and the state lock is released: a command
	// that finds it gone starts the next daemon, which must find the state directory free.
	published := false
	defer func() {
		if !published {
			return
		}
		if err := removeDiscovery(discoveryPath); err != nil {
			slog.Error("cannot remove the discovery file; commands take this daemon for a crashed one", "error", err)
		}
	}()
	// Discovery left behind names the port of a daemon that was killed, which its launches'
	// harnesses use; the state file names the port of one that stopped.
	port := 0
	if previous, err := control.ReadDiscovery(paths); err == nil {
		if u, err := url.Parse(previous.URL); err == nil {
			port, _ = strconv.Atoi(u.Port())
		}
		slog.Warn("the previous daemon stopped without shutting down", "pid", previous.PID, "url", previous.URL)
	}
	// The startup lock makes stale discovery replacement safe.
	if err := removeDiscovery(discoveryPath); err != nil {
		return err
	}
	// The state directory has one daemon, whose runtime directory is named after it; this lock also
	// keeps out a daemon reaching it through another cache.
	if err := securefs.EnsureDir(paths.State); err != nil {
		return err
	}
	stateLock := flock.New(filepath.Join(paths.State, "daemon.lock"))
	if ok, err := stateLock.TryLock(); err != nil || !ok {
		return errors.Join(fmt.Errorf("state directory %s is in use by another daemon", paths.State), err)
	}
	defer func() { _ = stateLock.Unlock() }()
	// The databases stay open until the daemon exits: the last writes, such as OAuth credentials
	// stored by s.manager.Close, come at the end of shutdown.
	stateDB, err := storage.Open(ctx, storage.State(paths.State), paths.Config)
	if err != nil {
		return fmt.Errorf("open state: %w", err)
	}
	defer func() { _ = stateDB.Close() }()
	cacheDB, err := storage.OpenCache(ctx, storage.Cache(paths.Cache))
	if err != nil {
		return fmt.Errorf("open cache: %w", err)
	}
	defer func() { _ = cacheDB.Close() }()
	inputs := &config.Inputs{}
	c, err := configstore.Load(
		paths.Config, stateDB,
		config.Options{Builtins: builtins, Cache: paths.Cache, Inputs: inputs},
	)
	configErr := err
	if err != nil {
		c = config.Bare(builtins)
		c.Root = paths.Config
		c.Daemon = config.Daemon{LeaseSeconds: 60, RenewSeconds: 20}
		if root, err := config.ReadRoot(paths.Config, builtins); err == nil {
			c.Daemon.Managed = root.Daemon.Managed
		}
	}
	// Holding the startup lock, no other daemon writes these directories.
	removeAbandonedTemporaries(paths.State, time.Now())
	state, err := daemonstate.New(stateDB).Load(time.Now())
	if err != nil {
		return fmt.Errorf("load daemon state: %w", err)
	}
	if port == 0 {
		port = state.Port
	}
	listener, err := listen(ctx, port)
	if err != nil {
		return err
	}
	defer func() { _ = listener.Close() }()
	// Launches and their MCP servers outlive ctx until shutdown ends them.
	serverCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	discovery := control.Discovery{
		Version:    control.Version,
		InstanceID: securefs.Token(),
		URL:        "http://" + listener.Addr().String(),
		Token:      securefs.Token(),
		Config:     paths.Config,
		PID:        os.Getpid(),
		Managed:    c.Daemon.Managed,
	}
	s := &Server{
		paths:     paths,
		adapters:  registry,
		builtins:  builtins,
		config:    c,
		configErr: configErr,
		inputs:    inputs,
		discovery: discovery,
		ctx:       serverCtx,
		cancel:    cancel,
		stop:      make(chan struct{}),
		drain:     newDrain(),
		launches:  map[string]*launch{},
		revoked:   state.Revoked,
		port:      listener.Addr().(*net.TCPAddr).Port,
		clients:   mcpclient.NewPool(),
		state:     stateDB,
		cache:     cacheDB,
		sessions:  sessionstore.NewCatalog(serverCtx, registry, cacheDB, stateDB),
		icons:     icons.NewStore(cacheDB),
		changed:   &notifier{},
	}
	s.shared = mcpruntime.NewShared(serverCtx, control.Version, s.changed.notify)
	s.served = mcpserved.New(serverCtx, paths.Cache, s.edited.notify, s.servedUses)
	if port != 0 && port != s.port {
		fmt.Fprintf(
			os.Stderr,
			"agx daemon: port %d is taken; harnesses holding endpoint URLs of port %d lose MCP access "+
				"until they get new ones\n",
			port,
			port,
		)
	}
	s.mu.Lock()
	s.saveState()
	s.mu.Unlock()
	// Launch files of launches whose wrappers did not attach them within a lease belong to
	// harnesses that ended while no daemon ran.
	started := time.Now()
	// Cleaning the cache waits as long, so that launches of earlier agx versions have attached.
	sweep := time.AfterFunc(time.Duration(c.Daemon.LeaseSeconds)*time.Second, func() {
		s.sweep(started)
		s.cleanCache(time.Now())
	})
	defer sweep.Stop()
	slog.Info("daemon started", "version", control.Version, "pid", os.Getpid(), "url", discovery.URL)
	s.manager = auth.New(discovery.URL+"/oauth/callback", secretstore.New(stateDB, paths.State))
	go s.reconcileLaunches()
	mux := http.NewServeMux()
	s.handle(mux, discovery.Token)
	mux.HandleFunc("/launch/", s.serveMCP)
	mux.HandleFunc("/oauth/callback", s.manager.Callback)
	tracked := s.drain.track(mux)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != listener.Addr().String() {
			http.Error(w, "invalid host", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && origin != discovery.URL {
			http.Error(w, "invalid origin", http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		tracked.ServeHTTP(w, r)
	}), ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 64 * 1024}
	// Discovery goes first: the listener queues connections meanwhile, and a wrapper whose old
	// client reaches this daemon on a reused port must find the token it needs then.
	if err := securefs.WritePrivateJSON(discoveryPath, discovery); err != nil {
		return err
	}
	published = true
	errCh := make(chan error, 1)
	go func() { errCh <- server.Serve(listener) }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	cleaning := time.NewTicker(time.Hour)
	defer cleaning.Stop()
	var serveErr error
	graceful := false
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case <-stop:
			graceful = true
			break loop
		case <-s.stop:
			graceful = true
			break loop
		case serveErr = <-errCh:
			break loop
		case <-ticker.C:
			s.expire()
			s.clients.Expire(time.Now())
		case now := <-cleaning.C:
			go s.cleanCache(now)
		}
	}
	s.drain.start()
	if graceful {
		s.settle(ctx)
	}
	launches := s.stopLaunches()
	s.clients.CloseAll()
	// Shutdown closes the listener at once; requests that outlasted the grace period end as
	// their MCP sessions close.
	shutdownCtx, stopShutdown := context.WithCancel(ctx)
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		_ = server.Shutdown(shutdownCtx)
	}()
	s.closeLaunches(launches)
	stopKilling := context.AfterFunc(ctx, s.shared.Kill)
	s.shared.Close()
	stopKilling()
	select {
	case <-shutdownDone:
	case <-time.After(time.Second):
	}
	stopShutdown()
	<-shutdownDone
	_ = server.Close()
	// Handlers cut off above may still be refreshing an OAuth token. The server invalidated the
	// stored refresh token once it answered, so exiting before storing the new one loses the login.
	refreshCtx, stopRefreshes := context.WithTimeout(context.Background(), auth.RefreshTimeout+5*time.Second)
	if err := s.manager.Close(refreshCtx); err != nil {
		slog.Error("OAuth credentials were not stored at shutdown", "error", err)
	}
	stopRefreshes()
	s.cancel()
	// Cancelled installations still remove what they started; they must not be cut off by exit.
	installCtx, stopInstalls := context.WithTimeout(context.Background(), forcedGrace)
	if !s.awaitInstalls(installCtx) {
		fmt.Fprintln(os.Stderr, "agx daemon: package installation did not stop in time")
	}
	stopInstalls()
	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		return serveErr
	}
	s.mu.Lock()
	restart := s.restart
	s.mu.Unlock()
	if restart {
		return ErrRestart
	}
	return nil
}

// handle serves the daemon's Connect services on mux to callers holding token.
func (s *Server) handle(mux *http.ServeMux, token string) {
	opts := []connect.HandlerOption{
		connect.WithInterceptors(gate{token: token, draining: s.drain.draining}),
		connect.WithReadMaxBytes(16 * 1024 * 1024),
	}
	path, handler := agxv1connect.NewConfigurationServiceHandler(s, opts...)
	mux.Handle(path, handler)
	path, handler = agxv1connect.NewPackageServiceHandler(s, opts...)
	mux.Handle(path, handler)
	path, handler = agxv1connect.NewLaunchServiceHandler(s, opts...)
	mux.Handle(path, handler)
	path, handler = agxv1connect.NewResourceServiceHandler(s, opts...)
	mux.Handle(path, handler)
	path, handler = agxv1connect.NewSessionProviderServiceHandler(s, opts...)
	mux.Handle(path, handler)
	path, handler = agxv1connect.NewRuntimeServiceHandler(s, opts...)
	mux.Handle(path, handler)
	path, handler = agxv1connect.NewSecretServiceHandler(s, opts...)
	mux.Handle(path, handler)
}

// settle waits for the grace period until requests in flight finished, or ctx ends.
func (s *Server) settle(ctx context.Context) {
	s.mu.Lock()
	grace := control.ShutdownGrace
	if s.grace > 0 {
		grace = s.grace
	}
	if s.forced {
		grace = min(grace, forcedGrace)
	}
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, grace)
	defer cancel()
	if !s.drain.wait(ctx) {
		fmt.Fprintf(os.Stderr, "agx daemon: requests still in flight after %s end now\n", grace)
	}
	if !s.awaitInstalls(ctx) {
		fmt.Fprintf(os.Stderr, "agx daemon: package installations still running after %s are cancelled\n", grace)
	}
}

// awaitInstalls refuses new package installations and waits until those running finished, or
// ctx ends; it reports whether they all finished.
func (s *Server) awaitInstalls(ctx context.Context) bool {
	s.mu.Lock()
	s.installsClosed = true
	s.mu.Unlock()
	done := make(chan struct{})
	go func() {
		s.installs.Wait()
		close(done)
	}()
	select {
	case <-done:
		return true
	case <-ctx.Done():
		return false
	}
}

// reload loads configuration on demand, skipping the load while every file it read is unchanged.
func (s *Server) reload() (*config.Config, error) {
	s.reloadMu.Lock()
	defer s.reloadMu.Unlock()
	s.mu.Lock()
	current, currentErr, inputs := s.config, s.configErr, s.inputs
	s.mu.Unlock()
	changed := inputs == nil || inputs.Changed()
	// A failed load is tried again: validation names files that are no inputs, such as a skill's
	// missing directory, whose return would otherwise go unnoticed.
	if !changed && currentErr == nil {
		return current, nil
	}
	inputs = &config.Inputs{}
	c, err := configstore.Load(
		s.paths.Config, s.state,
		config.Options{Builtins: s.builtins, Cache: s.paths.Cache, Inputs: inputs},
	)
	s.mu.Lock()
	defer s.mu.Unlock()
	if (err == nil) != (s.configErr == nil) {
		s.changed.notify()
	}
	s.configErr = err
	s.inputs = inputs
	if err == nil {
		s.config = c
	}
	// Changed configuration may mean a command secret's command now prints another value.
	if changed || err == nil {
		s.manager.ForgetHelpers()
	}
	return c, err
}

// Stop makes the daemon stop; without force, wrappers attach its active launches to the next
// daemon.
func (s *Server) Stop(
	ctx context.Context,
	req *connect.Request[v1.StopRequest],
) (*connect.Response[v1.StopResponse], error) {
	grace := req.Msg.Grace.AsDuration()
	if req.Msg.Grace != nil && grace <= 0 {
		return nil, rpcError(connect.CodeInvalidArgument, "grace must be a positive duration")
	}
	if req.Msg.Restart && !s.discovery.Managed {
		return nil, rpcError(connect.CodeFailedPrecondition, "daemon is not externally managed")
	}
	s.expire()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.forced = s.forced || req.Msg.Force
	if grace > 0 {
		s.grace = grace
	}
	var kept uint32
	for _, l := range s.launches {
		if active(l.view.State) && l.view.ParentLaunchId == "" && !s.forced {
			kept++
		}
	}
	select {
	case <-s.stop:
	default:
		s.restart = req.Msg.Restart
		close(s.stop)
	}
	// Draining starts before the caller learns of the stop, so a command right after it finds this
	// daemon stopping instead of using it until its listener closes.
	s.drain.start()
	return connect.NewResponse(&v1.StopResponse{KeptLaunches: kept}), nil
}

// listen binds the loopback port of the previous daemon when there was one and it is free, so
// endpoint URLs given to running harnesses keep working, and any free port otherwise.
func listen(ctx context.Context, port int) (net.Listener, error) {
	config := &net.ListenConfig{}
	if port != 0 {
		listener, err := config.Listen(ctx, "tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
		if err == nil {
			return listener, nil
		}
	}
	return config.Listen(ctx, "tcp4", "127.0.0.1:0")
}

// notifier wakes those waiting for the next change.
type notifier struct {
	mu sync.Mutex
	ch chan struct{}
}

func (n *notifier) notify() {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ch != nil {
		close(n.ch)
		n.ch = nil
	}
}

// next closes at the next change.
func (n *notifier) next() <-chan struct{} {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ch == nil {
		n.ch = make(chan struct{})
	}
	return n.ch
}

func equalBearer(header, token string) bool {
	return subtle.ConstantTimeCompare([]byte(header), []byte("Bearer "+token)) == 1
}

func diagnostic(code, summary string) *v1.Diagnostic {
	return &v1.Diagnostic{Severity: v1.Diagnostic_SEVERITY_ERROR, Code: code, Summary: summary}
}

func (s *Server) serveMCP(w http.ResponseWriter, r *http.Request) {
	parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/launch/"), "/mcp/", 2)
	if len(parts) != 2 {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	l := s.launches[parts[0]]
	_, revoked := s.revoked[parts[0]]
	grant, bearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	attaching := !revoked && (l == nil || l.view.State == v1.Launch_STATE_EXPIRED || time.Now().After(l.expires))
	valid := !revoked && l != nil && active(l.view.State) && bearer && matches(l.grant, grant)
	s.mu.Unlock()
	if attaching {
		// The launch's wrapper attaches it once it notices this daemon.
		w.Header().Set("Retry-After", "1")
		http.Error(w, "launch not attached yet; retry shortly", http.StatusServiceUnavailable)
		return
	}
	if !valid {
		http.Error(w, "invalid or ended launch grant", http.StatusUnauthorized)
		return
	}
	// A stopping daemon finishes the sessions it serves but opens none; event streams would
	// outlast it.
	if s.drain.draining() &&
		(parts[1] == string(config.AgxMCP) || r.Header.Get("Mcp-Session-Id") == "" || r.Method == http.MethodGet) {
		refuse(w)
		return
	}
	if parts[1] == string(config.AgxMCP) {
		r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
		s.agxHandler(l).ServeHTTP(w, r)
		return
	}
	s.mu.Lock()
	e := l.allEndpoints()[config.ID(parts[1])]
	s.mu.Unlock()
	if e == nil {
		http.Error(w, "MCP server not selected for launch", http.StatusForbidden)
		return
	}
	e.ServeHTTP(w, r)
}

// removeDiscovery deletes the discovery file. On Windows a command reading it at that moment
// makes the removal fail, so it retries briefly.
func removeDiscovery(path string) error {
	var err error
	for range 20 {
		if err = os.Remove(path); err == nil || errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return err
}

func configError(err error) error {
	return configInvalid("daemon configuration invalid: "+err.Error(), err)
}

// store is where the daemon keeps what the daemon after it needs.
func (s *Server) store() daemonstate.Store { return daemonstate.New(s.state) }

// saveState keeps the port and revocations together; s.mu must be held.
func (s *Server) saveState() {
	if err := s.store().Save(daemonstate.State{Port: s.port, Revoked: s.revoked}); err != nil {
		fmt.Fprintf(os.Stderr, "agx daemon: cannot save daemon state: %v\n", err)
	}
}

// shortID abbreviates a launch ID for the log, as git does commits.
func shortID(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}
