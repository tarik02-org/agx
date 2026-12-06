// Package daemonclient finds the daemon of a state directory, starts, stops, and restarts it, and
// calls it. Only a daemon that holds the startup lock is trusted with tokens and secrets.
package daemonclient

import (
	"context"
	"net/http"
	"time"

	"connectrpc.com/connect"

	"github.com/tarik02-org/agx/gen/agx/v1/agxv1connect"
	"github.com/tarik02-org/agx/internal/control"
	"github.com/tarik02-org/agx/internal/platform"
)

const (
	// CallTimeout bounds unary calls that carry no deadline of their own.
	CallTimeout = 20 * time.Second
	// LaunchTimeout bounds preparing a launch, which may compile and install snapshot artifacts.
	LaunchTimeout = 2 * time.Minute
)

// Client calls the daemon that Discovery names.
type Client struct {
	Discovery control.Discovery
	Config    agxv1connect.ConfigurationServiceClient
	Packages  agxv1connect.PackageServiceClient
	Launches  agxv1connect.LaunchServiceClient
	Runtime   agxv1connect.RuntimeServiceClient
	Secrets   agxv1connect.SecretServiceClient
}

// New connects to the daemon that holds the startup lock, without starting one.
func New(paths platform.Paths) (*Client, error) {
	d, err := Discover(paths)
	if err != nil {
		return nil, err
	}
	return Dial(d), nil
}

// Discover reads the endpoint of the daemon that holds the startup lock. Discovery outlives
// a daemon that stopped without shutting down, and its port may since belong to another user's
// process, which would be sent secrets and decide what a launch runs. Only the lock, in a
// directory no other user opens, tells the daemon from that process. A daemon of another root
// configuration owns the state directory: the error is a platform.BoundError.
func Discover(paths platform.Paths) (control.Discovery, error) {
	d, err := control.ReadDiscovery(paths)
	if err != nil {
		return d, err
	}
	held, err := lockHeld(paths)
	if err != nil {
		return d, err
	}
	if !held {
		return d, control.ErrStale
	}
	if d.Config != paths.Config {
		return d, &platform.BoundError{State: paths.State, Bound: d.Config, Config: paths.Config}
	}
	return d, nil
}

// Dial calls the daemon d names; it does not check that the daemon holds the startup lock.
func Dial(d control.Discovery) *Client {
	httpClient := &http.Client{
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	options := connect.WithInterceptors(daemonInterceptor{token: d.Token})
	return &Client{
		Discovery: d,
		Config:    agxv1connect.NewConfigurationServiceClient(httpClient, d.URL, options),
		Packages:  agxv1connect.NewPackageServiceClient(httpClient, d.URL, options),
		Launches:  agxv1connect.NewLaunchServiceClient(httpClient, d.URL, options),
		Runtime:   agxv1connect.NewRuntimeServiceClient(httpClient, d.URL, options),
		Secrets:   agxv1connect.NewSecretServiceClient(httpClient, d.URL, options),
	}
}

// WithToken authorizes a call with a token other than the daemon's, such as a launch's lifecycle token.
func WithToken[T any](msg *T, token string) *connect.Request[T] {
	r := connect.NewRequest(msg)
	r.Header().Set("Authorization", "Bearer "+token)
	return r
}

// daemonInterceptor authorizes calls that carry no token of their own with the daemon's, and
// bounds unary calls without a deadline by CallTimeout. Streams, such as a login waiting for the
// browser, run as long as they need.
type daemonInterceptor struct{ token string }

func (i daemonInterceptor) authorize(header http.Header) {
	if header.Get("Authorization") == "" {
		header.Set("Authorization", "Bearer "+i.token)
	}
}

func (i daemonInterceptor) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc {
	return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		i.authorize(req.Header())
		if _, ok := ctx.Deadline(); !ok {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, CallTimeout)
			defer cancel()
		}
		return next(ctx, req)
	}
}

func (i daemonInterceptor) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return func(ctx context.Context, spec connect.Spec) connect.StreamingClientConn {
		conn := next(ctx, spec)
		i.authorize(conn.RequestHeader())
		return conn
	}
}

func (daemonInterceptor) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	return next
}
