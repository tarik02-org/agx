package mcpclient

import (
	"context"
	"errors"
	"fmt"

	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/jsonrpc"

	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpruntime"
)

// Failure classifies a failed exchange with server id, preferring the endpoint's own
// diagnosis, which names the cause without values.
func Failure(
	ctx context.Context,
	id config.ID,
	definition config.MCPServer,
	endpoint *mcpruntime.Endpoint,
	err error,
) error {
	var state, problem string
	if endpoint != nil {
		state, problem = endpoint.State()
	}
	var wire *jsonrpc.Error
	answered := Answered(err)
	switch {
	case state == "needs_auth":
		message := fmt.Sprintf("MCP server %s needs a login: %s", id, problem)
		if definition.Auth.Secret != "" {
			message += "; run agx secret login " + string(definition.Auth.Secret)
		}
		return rpcError(connect.CodeUnauthenticated, message)
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return rpcError(connect.CodeDeadlineExceeded, fmt.Sprintf("MCP server %s did not answer in time", id))
	case errors.Is(ctx.Err(), context.Canceled):
		return connect.NewError(connect.CodeCanceled, ctx.Err())
	case answered && errors.As(err, &wire) && wire.Code == jsonrpc.CodeInvalidParams:
		return rpcError(connect.CodeInvalidArgument, fmt.Sprintf("MCP server %s: %s", id, wire.Message))
	case answered && errors.As(err, &wire):
		return rpcError(connect.CodeFailedPrecondition, fmt.Sprintf("MCP server %s: %s", id, wire.Message))
	case problem != "":
		return rpcError(connect.CodeFailedPrecondition, fmt.Sprintf("MCP server %s: %s", id, problem))
	}
	return rpcError(connect.CodeFailedPrecondition, fmt.Sprintf("MCP server %s: %v", id, err))
}

// Answered reports whether err is a JSON-RPC error the server sent, rather than one the
// client's transport reports for a failed exchange.
func Answered(err error) bool {
	var wire *jsonrpc.Error
	if !errors.As(err, &wire) {
		return false
	}
	switch wire.Code {
	// The SDK's own codes: unknown error, client or server closing, and rejected by transport.
	case -32001, -32003, -32004, -32005:
		return false
	}
	return true
}

func rpcError(code connect.Code, message string) *connect.Error {
	return connect.NewError(code, errors.New(message))
}
