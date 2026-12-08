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
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	"github.com/gofrs/flock"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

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
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpruntime"
	"github.com/tarik02-org/agx/internal/mcpskills"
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
	target  adapters.Target
	ended   time.Time
	created time.Time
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
	mu        sync.Mutex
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
	if err := stopEarlierDaemon(ctx, paths); err != nil {
		return err
	}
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
	state, err := daemonstate.New(stateDB, paths.Config).Load(time.Now())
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

// gate admits a call to a procedure. A unary interceptor alone would leave streaming procedures
// open to callers without the management token.
type gate struct {
	token    string
	draining func() bool
}

func (g gate) admit(spec connect.Spec, header http.Header) error {
	// Lifecycle procedures check the lifecycle token, and tool procedures accept a launch
	// grant instead of the management token; they authorize themselves.
	if !selfAuthorized[spec.Procedure] && !equalBearer(header.Get("Authorization"), g.token) {
		return rpcError(connect.CodeUnauthenticated, "management credential required")
	}
	if g.draining() && startsWork[spec.Procedure] {
		return refusal()
	}
	return nil
}

func (g gate) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc {
	return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		if err := g.admit(req.Spec(), req.Header()); err != nil {
			return nil, err
		}
		return next(ctx, req)
	}
}

func (gate) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return next
}

func (g gate) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	return func(ctx context.Context, conn connect.StreamingHandlerConn) error {
		if err := g.admit(conn.Spec(), conn.RequestHeader()); err != nil {
			return err
		}
		return next(ctx, conn)
	}
}

// selfAuthorized are the procedures that check their own credentials.
var selfAuthorized = map[string]bool{
	agxv1connect.ResourceServiceWatchResourcesProcedure: true,
	agxv1connect.LaunchServiceRenewLaunchProcedure:      true,
	agxv1connect.LaunchServiceFinishLaunchProcedure:     true,
	agxv1connect.RuntimeServiceListToolsProcedure:       true,
	agxv1connect.RuntimeServiceCallToolProcedure:        true,
}

// startsWork are the procedures a stopping daemon refuses, so that callers retry them with the
// next daemon.
var startsWork = map[string]bool{
	agxv1connect.ResourceServicePrepareResourcesProcedure:         true,
	agxv1connect.ResourceServiceWatchResourcesProcedure:           true,
	agxv1connect.LaunchServicePrepareLaunchProcedure:              true,
	agxv1connect.LaunchServiceAttachLaunchProcedure:               true,
	agxv1connect.LaunchServicePrepareThreadLaunchProcedure:        true,
	agxv1connect.PackageServiceInstallProcedure:                   true,
	agxv1connect.PackageServicePreviewSourceProcedure:             true,
	agxv1connect.ConfigurationServiceUpdateConfigurationProcedure: true,
	agxv1connect.ConfigurationServiceWriteResourceFileProcedure:   true,
	agxv1connect.RuntimeServiceListToolsProcedure:                 true,
	agxv1connect.RuntimeServiceCallToolProcedure:                  true,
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

func active(state v1.Launch_State) bool {
	return state == v1.Launch_STATE_PREPARED || state == v1.Launch_STATE_RUNNING
}

// extend sets when the launch's lease runs out; s.mu must be held.
func (l *launch) extend(expires time.Time) {
	l.expires = expires
	l.view.ExpiresAt = timestamppb.New(expires)
}

// end must be called with s.mu held; endpoint and cache cleanup run outside it. A launch's
// thread launches end with it. A revocation is saved by the caller.
func (s *Server) end(l *launch, state v1.Launch_State) {
	if !active(l.view.State) {
		// Its wrapper attaches an expired launch again unless a revocation refuses that.
		if state == v1.Launch_STATE_REVOKED && l.view.State == v1.Launch_STATE_EXPIRED {
			l.view.State = state
			s.revoke(l.view.Id, time.Now())
			s.changed.notify()
			go s.release(l.view.Id, nil)
			for _, child := range s.children(l) {
				s.end(child, state)
			}
		}
		return
	}
	l.view.State = state
	l.ended = time.Now()
	l.cancel()
	s.changed.notify()
	if state == v1.Launch_STATE_REVOKED {
		s.revoke(l.view.Id, l.ended)
	}
	// A finished launch is the normal outcome; the others cut a running harness off.
	if state != v1.Launch_STATE_FINISHED && l.view.ParentLaunchId == "" {
		attrs := []any{"launch", shortID(l.view.Id), "harness", l.view.Harness, "state", savedEnd(state)}
		if state == v1.Launch_STATE_EXPIRED {
			attrs = append(attrs, "reason", expiryReason(l.wrapperPID, l.harnessPID, platform.Alive))
		}
		slog.Info("launch ended", attrs...)
	}
	s.clients.CloseLaunch(l.view.Id)
	if (state == v1.Launch_STATE_FINISHED || state == v1.Launch_STATE_REVOKED) && len(l.attachments) > 0 {
		go s.discardAttachments(l.view.Id)
	}
	if state == v1.Launch_STATE_EXPIRED {
		// Its wrapper may attach the launch again, and its harness still reads the launch files.
		go closeEndpoints(l.allEndpoints())
	} else {
		go s.release(l.view.Id, l.allEndpoints())
	}
	for _, child := range s.children(l) {
		s.end(child, state)
	}
}

// revoke refuses attaching a launch from now on; s.mu must be held.
func (s *Server) revoke(id string, at time.Time) {
	if s.revoked == nil {
		s.revoked = map[string]time.Time{}
	}
	s.revoked[id] = at
}

// children lists a launch's thread launches; s.mu must be held.
func (s *Server) children(l *launch) []*launch {
	children := []*launch{}
	for _, child := range s.launches {
		if child.view.ParentLaunchId == l.view.Id {
			children = append(children, child)
		}
	}
	return children
}

func (s *Server) release(id string, endpoints map[config.ID]*mcpruntime.Endpoint) {
	closeEndpoints(endpoints)
	_ = os.RemoveAll(filepath.Join(s.paths.Cache, "launches", id))
}

func closeEndpoints(endpoints map[config.ID]*mcpruntime.Endpoint) {
	var wg sync.WaitGroup
	for _, e := range endpoints {
		wg.Go(e.Close)
	}
	wg.Wait()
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

func (s *Server) expire() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for _, l := range s.launches {
		if active(l.view.State) && now.After(l.expires) {
			s.end(l, v1.Launch_STATE_EXPIRED)
		}
	}
	s.prune(now)
}

// stopLaunches refuses new launches from now on and returns the daemon's launches. A forced stop
// revokes them; otherwise their launch files stay for the next daemon.
func (s *Server) stopLaunches() []*launch {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopped = true
	launches := []*launch{}
	for _, l := range s.launches {
		if s.forced {
			s.end(l, v1.Launch_STATE_REVOKED)
		}
		launches = append(launches, l)
	}
	if s.forced {
		s.saveState()
	}
	slog.Info("daemon stopping", "launches", len(launches), "forced", s.forced)
	return launches
}

// closeLaunches ends the MCP sessions of launches, letting their servers exit; for a forced
// stop, it also removes their launch files.
func (s *Server) closeLaunches(launches []*launch) {
	s.mu.Lock()
	forced := s.forced
	s.mu.Unlock()
	var cleanup sync.WaitGroup
	for _, l := range launches {
		s.mu.Lock()
		endpoints := l.allEndpoints()
		s.mu.Unlock()
		// end releases asynchronously; wait here so shutdown does not leave cache dirs.
		if forced {
			cleanup.Go(func() { s.release(l.view.Id, endpoints) })
		} else {
			cleanup.Go(func() { closeEndpoints(endpoints) })
		}
	}
	cleanup.Wait()
}

// sweep removes the launch files, older than started, of launches the daemon does not hold.
func (s *Server) sweep(started time.Time) {
	root := filepath.Join(s.paths.Cache, "launches")
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		owner, err := os.ReadFile(filepath.Join(root, entry.Name(), "configuration"))
		if err != nil || string(owner) != s.paths.Config {
			continue
		}
		s.mu.Lock()
		held := s.launches[entry.Name()] != nil
		s.mu.Unlock()
		if info, err := entry.Info(); err == nil && !held && info.ModTime().Before(started) {
			_ = os.RemoveAll(filepath.Join(root, entry.Name()))
		}
	}
}

// cacheLeftovers are the name prefixes of what interrupted writes and installations leave, by
// cache subdirectory.
var cacheLeftovers = map[string][]string{
	".":                               {".agx-"},
	"sessions":                        {".agx-"},
	"packages":                        {".install-", ".inspect-"},
	filepath.Join("packages", "pins"): {".agx-"},
	"native":                          {".plugin-"},
	filepath.Join("native", "marketplace", ".agents", "plugins"): {".agx-"},
}

// abandonedCacheEntry is the age past which a staged cache entry was left by a process that
// stopped before finishing it.
const abandonedCacheEntry = time.Hour

// cleanCache removes the artifact directories launches no longer use, and what interrupted
// writes and installations left in the cache.
func (s *Server) cleanCache(now time.Time) {
	adapters.RemoveUnusedArtifacts(s.paths.Cache, now)
	mcpskills.NewStore(s.paths.Cache).RemoveUnused(now)
	mcpinstructions.NewStore(s.paths.Cache).RemoveUnused(now)
	for sub, prefixes := range cacheLeftovers {
		dir := filepath.Join(s.paths.Cache, sub)
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !slices.ContainsFunc(prefixes, func(p string) bool { return strings.HasPrefix(entry.Name(), p) }) {
				continue
			}
			if info, err := entry.Info(); err == nil && now.Sub(info.ModTime()) > abandonedCacheEntry {
				_ = os.RemoveAll(filepath.Join(dir, entry.Name()))
			}
		}
	}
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

// prune must be called with s.mu held.
func (s *Server) prune(now time.Time) {
	cutoff := now.Add(-historyRetention)
	for id, l := range s.launches {
		if !active(l.view.State) && l.ended.Before(cutoff) {
			delete(s.launches, id)
			if l.view.State == v1.Launch_STATE_EXPIRED {
				go s.release(id, nil)
			}
		}
	}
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
		s.sessionHandler(l).ServeHTTP(w, r)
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

// runtime reports the last configuration load rather than reloading: commands probe the daemon
// with it before every launch, and a reload can take seconds where reading files is slow.
func (s *Server) runtime() *v1.RuntimeView {
	type server struct {
		launchID string
		id       config.ID
		endpoint *mcpruntime.Endpoint
	}
	s.mu.Lock()
	view := &v1.RuntimeView{DaemonInstanceId: s.discovery.InstanceID, Version: control.Version}
	if s.configErr != nil {
		view.Diagnostics = append(
			view.Diagnostics,
			diagnostic(
				"invalid_config",
				"Configuration reload failed; active launches retain their snapshots. Run agx config validate.",
			),
		)
	}
	servers := []server{}
	for _, l := range s.launches {
		view.Launches = append(view.Launches, proto.Clone(l.view).(*v1.Launch))
		if active(l.view.State) {
			for id, e := range l.allEndpoints() {
				servers = append(servers, server{launchID: l.view.Id, id: id, endpoint: e})
			}
		}
	}
	s.mu.Unlock()
	for _, c := range servers {
		state := v1.McpRuntime_STATE_CONNECTING
		current, problem := c.endpoint.State()
		switch current {
		case "ready":
			state = v1.McpRuntime_STATE_READY
		case "needs_auth":
			state = v1.McpRuntime_STATE_NEEDS_AUTH
		case "failed":
			state = v1.McpRuntime_STATE_FAILED
		}
		runtime := &v1.McpRuntime{LaunchId: c.launchID, McpId: string(c.id), State: state}
		if problem != "" {
			runtime.Diagnostics = append(runtime.Diagnostics, diagnostic("mcp_"+current, problem))
		}
		view.McpServers = append(view.McpServers, runtime)
	}
	sort.Slice(view.Launches, func(i, j int) bool { return view.Launches[i].Id < view.Launches[j].Id })
	sort.Slice(view.McpServers, func(i, j int) bool {
		a, b := view.McpServers[i], view.McpServers[j]
		return a.LaunchId+"/"+a.McpId < b.LaunchId+"/"+b.McpId
	})
	return view
}

func (s *Server) Validate(
	ctx context.Context,
	req *connect.Request[v1.ValidateRequest],
) (*connect.Response[v1.ValidateResponse], error) {
	_, err := s.reload()
	out := &v1.ValidateResponse{}
	if err != nil {
		out.Diagnostics = append(
			out.Diagnostics,
			diagnostic(
				"invalid_config",
				"Configuration is invalid; run agx config validate for local source diagnostics.",
			),
		)
	}
	return connect.NewResponse(out), nil
}

func (s *Server) Resolve(
	ctx context.Context,
	req *connect.Request[v1.ResolveRequest],
) (*connect.Response[v1.ResolveResponse], error) {
	c, err := s.reload()
	if err != nil {
		return nil, configError(err)
	}
	if req.Msg.Directory == "" || !filepath.IsAbs(req.Msg.Directory) {
		return nil, rpcError(connect.CodeInvalidArgument, "directory must be absolute")
	}
	if req.Msg.Harness != "" {
		if _, err := c.Harness(req.Msg.Harness); err != nil {
			return nil, rpcError(connect.CodeInvalidArgument, err.Error())
		}
	}
	snapshot, err := s.resolve(c, req.Msg.Directory, req.Msg.Harness)
	if err != nil {
		return nil, rpcError(
			connect.CodeFailedPrecondition,
			fmt.Sprintf("cannot resolve directory %s: %v", req.Msg.Directory, err),
		)
	}
	return connect.NewResponse(resolveMessage(snapshot)), nil
}

func (s *Server) GetRuntime(
	ctx context.Context,
	req *connect.Request[v1.GetRuntimeRequest],
) (*connect.Response[v1.GetRuntimeResponse], error) {
	if req.Msg.ProbeOnly {
		// A stopping daemon is no daemon to use; the caller waits for the next one.
		if s.drain.draining() {
			return nil, refusal()
		}
		return connect.NewResponse(&v1.GetRuntimeResponse{}), nil
	}
	return connect.NewResponse(&v1.GetRuntimeResponse{Runtime: s.runtime()}), nil
}

func (s *Server) WatchRuntime(
	ctx context.Context,
	req *connect.Request[v1.WatchRuntimeRequest],
	stream *connect.ServerStream[v1.WatchRuntimeResponse],
) error {
	previous := ""
	for {
		changed := s.changed.next()
		view := s.runtime()
		hash := config.Digest(view)
		if hash != previous {
			if err := stream.Send(&v1.WatchRuntimeResponse{Runtime: view}); err != nil {
				return err
			}
			previous = hash
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.drain.stopping.Done():
			return refusal()
		case <-changed:
		}
		// Changes come in bursts, such as a launch's MCP servers starting; one view covers them.
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.drain.stopping.Done():
			return refusal()
		case <-time.After(watchCoalesce):
		}
	}
}

// watchCoalesce is how long a runtime watch waits after a change for the ones following it.
const watchCoalesce = 250 * time.Millisecond

// warnMissing logs the missing packages a launch goes without, once per package.
func warnMissing(snapshot *config.Snapshot) {
	for _, warning := range snapshot.Config.MissingWarnings(snapshot.Missing) {
		fmt.Fprintf(os.Stderr, "agx daemon: warning: %s\n", warning)
	}
}

func resolveMessage(s *config.Snapshot) *v1.ResolveResponse {
	out := &v1.ResolveResponse{
		Snapshot: &v1.Snapshot{
			Id:                  s.ID,
			Directory:           s.Directory,
			Harness:             s.Harness,
			RequiredEnvironment: s.RequiredEnvironment,
		},
	}
	for _, warning := range s.Config.MissingWarnings(s.Missing) {
		out.Diagnostics = append(out.Diagnostics, &v1.Diagnostic{
			Severity: v1.Diagnostic_SEVERITY_WARNING,
			Code:     "package_not_installed",
			Summary:  warning,
		})
	}
	resource := func(r config.Resource) *v1.ResourceRef {
		out := &v1.ResourceRef{}
		switch r.Kind {
		case "skill":
			out.Resource = &v1.ResourceRef_SkillId{SkillId: string(r.ID)}
		case "instructions":
			out.Resource = &v1.ResourceRef_InstructionsId{InstructionsId: string(r.ID)}
		case "mcp":
			out.Resource = &v1.ResourceRef_McpId{McpId: string(r.ID)}
		}
		return out
	}
	for _, r := range s.Resources {
		out.Snapshot.Resources = append(out.Snapshot.Resources, resource(r))
	}
	for _, t := range s.Traces {
		trace := &v1.ResourceTrace{Resource: resource(t.Resource)}
		for _, step := range t.Steps {
			change := v1.ResolutionStep_CHANGE_ADD
			if step.Change == "remove" {
				change = v1.ResolutionStep_CHANGE_REMOVE
			}
			chain := []string{}
			for _, id := range step.BundleChain {
				chain = append(chain, string(id))
			}
			trace.Steps = append(
				trace.Steps,
				&v1.ResolutionStep{
					Change: change,
					Source: &v1.SourceLocation{
						Path:   step.Source.Path,
						Local:  step.Source.Local,
						Line:   uint32(step.Source.Line),
						Column: uint32(step.Source.Column),
					},
					ScopeDirectory: step.Directory,
					Harness:        step.Harness,
					BundleChain:    chain,
				},
			)
		}
		out.Traces = append(out.Traces, trace)
	}
	out.Settings = harnessSettings(s)
	return out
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

// expiryReason says why a lease ran out, from whether the wrapper and harness processes its last
// renewal reported still run. A host that terminates the wrapper on Windows leaves an untied
// harness running; a live wrapper renewing too rarely means a stalled daemon or a sleeping host.
func expiryReason(wrapper, harness int, alive func(int) bool) string {
	switch {
	case harness == 0:
		return "no renewal"
	case !alive(harness) && wrapper != 0 && !alive(wrapper):
		return "wrapper and harness gone"
	case !alive(harness):
		return "harness gone"
	case wrapper == 0:
		return "harness still running"
	case !alive(wrapper):
		return "wrapper gone, harness still running"
	}
	return "renewals stopped, wrapper still running"
}

// savedEnd names how a launch ended, for the log.
func savedEnd(state v1.Launch_State) string {
	switch state {
	case v1.Launch_STATE_REVOKED:
		return "revoked"
	case v1.Launch_STATE_EXPIRED:
		return "expired"
	case v1.Launch_STATE_FINISHED:
		return "finished"
	case v1.Launch_STATE_UNSPECIFIED, v1.Launch_STATE_PREPARED, v1.Launch_STATE_RUNNING:
	}
	return "unknown"
}

// abandonedTemporary matches the temporary files securefs.WritePrivate creates; one that outlives its
// write was left by a process killed mid-write.
var abandonedTemporary = regexp.MustCompile(`^\.agx-[0-9]+$`)

// removeAbandonedTemporaries deletes temporary files in dir that a killed process left. Commands
// write launch records there too, so only files older than any write could take are removed.
func removeAbandonedTemporaries(dir string, now time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !abandonedTemporary.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil || now.Sub(info.ModTime()) < 10*time.Minute {
			continue
		}
		if err := os.Remove(filepath.Join(dir, entry.Name())); err == nil {
			slog.Info("removed a file an interrupted write left", "file", filepath.Join(dir, entry.Name()))
		}
	}
}

// store is where the daemon keeps what the daemon after it needs.
func (s *Server) store() daemonstate.Store { return daemonstate.New(s.state, s.paths.Config) }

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
