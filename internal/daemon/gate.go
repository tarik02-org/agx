package daemon

import (
	"context"
	"net/http"

	"connectrpc.com/connect"

	"github.com/tarik02-org/agx/gen/agx/v1/agxv1connect"
)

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
	agxv1connect.LaunchServicePlanThreadSystemPromptProcedure:     true,
	agxv1connect.PackageServiceInstallProcedure:                   true,
	agxv1connect.PackageServicePreviewSourceProcedure:             true,
	agxv1connect.ConfigurationServiceUpdateConfigurationProcedure: true,
	agxv1connect.ConfigurationServiceWriteResourceFileProcedure:   true,
	agxv1connect.RuntimeServiceListToolsProcedure:                 true,
	agxv1connect.RuntimeServiceCallToolProcedure:                  true,
}
