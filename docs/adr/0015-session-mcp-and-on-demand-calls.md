# 0015. Give every launch a built-in agx MCP server, and call MCP servers on demand

Status: accepted.

## Context

Every MCP server in a harness's tool list costs context in every request, whether used or not.
Servers used now and then (a tracker, a cloud console) are better found and called when needed.
A running agent may also need a server it was not started with, or want to save configuration,
and rewriting native harness configuration cannot reliably refresh a running tool catalog.
Separate clients such as mcporter would need their own server list, credentials, and processes,
all of which agx already owns.

## Decision

**On-demand servers.** An MCP server takes `load: native | on_demand` and a `description`.
Adapters leave on-demand servers out of the harness's configuration; the launch still holds
their endpoints. This behaves the same in every harness.

**The built-in `agx` server.** Every managed launch (each thread launch, for multi-thread
hosts) gets a native MCP server named `agx` at `/launch/<id>/mcp/agx`, under its grant; the ID
is reserved. It is created on first request, and launching performs no upstream discovery. Its
tools:

| Tool                             | Purpose                                                      |
| -------------------------------- | ------------------------------------------------------------ |
| `get_context`                    | the launch's identity, selection, and configuration revision |
| `list_resources`, `get_resource` | browse every configured resource, credentials redacted       |
| `update_configuration`           | semantic edits to local configuration (ADR 0002)             |
| `attach_mcp`, `detach_mcp`       | add a configured or ad-hoc server to this launch only        |
| `search_tools`, `call_tool`      | schemas and calls for selected and attached servers          |

Persistent edits commit at once with revision checks and full validation; running launches take
their MCP changes through reconciliation (ADR 0011). A temporary attachment changes neither
configuration nor the native tool catalog, keeps its ID even if the directory later selects a
server of that name, and lasts for the launch. It is stored in `launch_attachments`, sealed
under the launch grant's hash (ad-hoc definitions may carry literal credentials), so it survives
daemon replacement without a keychain prompt; finishing or revoking the launch deletes it.

**Shell and scripts.** `agx mcp tools`, `agx mcp call <server>.<tool> key=value...`, and
`agx mcp types` use the `ListTools` and `CallTool` RPCs. Inside a launch (`AGX_LAUNCH_ID`,
`AGX_MCP_GRANT`) they reach that launch's servers with its grant; outside one, the management
token and the current directory's selection; `--all` reaches every configured server. Arguments
are coerced by the tool's schema; binary content goes to files. `agx mcp types` emits typed
declarations and a dependency-free ES module client that calls the same RPC. Execution and
credentials stay in the daemon; clients get results only.

**Pooled client sessions.** The daemon keeps one client session per launch (or CLI scope) and
server over in-memory connections to the endpoint, closed after five idle minutes, so repeated
calls neither respawn stdio servers nor initialize again.

## Consequences

- An agent can discover and use any configured server without a restart.
- Resource browsing is a convenience boundary, not a sandbox: the same user's processes already
  have management authority, which is also why `--all` works inside a launch.
- Elicitation requests from servers called this way are refused.

## Alternatives rejected

- **Refreshing native tool catalogs per harness:** inconsistent support.
- **Exposing every configured server's tools at launch:** startup work and context cost.
- **Attaching by changing persistent configuration:** surprising side effects.
- **Leaving shell calls to mcporter, or having the CLI connect to endpoints itself:** duplicate
  credentials, or a stdio process per call.
- **Per-harness defaults for on-demand loading:** the same configuration would behave
  differently across harnesses.
