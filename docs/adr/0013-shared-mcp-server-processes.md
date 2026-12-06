# 0013. Share stdio MCP server processes across launches only on request

Status: accepted.

## Context

By default every MCP session of every launch gets its own stdio process. That is safe, but
costly for servers whose value is warm state: a file search server that indexes a project and
remembers what the user opened rebuilds its index for each launch. A project with three launches
and an `agx mcp call` runs four copies.

## Decision

An MCP server definition takes `share: none | directory | repo | global` (default `none`), or
`{type: <mode>, idle: <duration>}`.

- `none`: one process per session, as before.
- `directory`: one process per **share key**: the server, the launch directory, a digest of the
  resolved definition, the secret definitions it uses, and the values of the environment inputs
  it reads. Every launch, thread launch, resource lease, and `agx mcp call` with a matching key
  uses it.
- `repo`: the same, keyed on the closest directory holding `.git` (a worktree is its own root);
  outside a repository, the launch directory.
- `global`: no root; for servers that do not depend on their working directory.

A shared stdio server without an explicit `cwd` runs in its root (the home directory for
`global`). `share` is rejected on HTTP servers: an HTTP upstream already serves many sessions.

**Multiplexing.** A stdio server speaks to one client, so a shared server parses JSON-RPC and
owns one upstream session:

- The first client's `initialize` initializes upstream with agx's own capabilities; every client
  gets the cached result, with the protocol version negotiated per client.
- Request IDs and progress tokens are remapped; cancellation is forwarded only for the client's
  own requests; list-change notifications fan out; resource subscriptions are reference-counted;
  the upstream log level is the most verbose any client asked for.
- agx declares no sampling or elicitation upstream and refuses such requests: no single client
  owns the session. For `directory` and `repo`, agx answers `roots/list` with the one root.
- Anything else unknown is refused rather than forwarded blindly.

**Lifetime.** A shared server starts with its first client session and is reference-counted by
client sessions (64 at most). When the last ends it stays warm for `idle` (default 5 minutes),
then stops. A changed key yields a new server; reconciliation (ADR 0011) moves launches to it.
A crash fails requests in flight and ends client sessions; the next session starts a new
process. `agx mcp ps` (`ListMcpProcesses`) lists every stdio process the daemon runs, shared
or not, with the launches using it.

## Consequences

- Servers that keep per-session state (a selected workspace, a signed-in user) would mix
  clients up; agx cannot detect this, which is why sharing is opt-in per server.
- Scoping is unchanged: sharing only joins requests that already passed the launch's checks.
  Different credentials, commands, or environments never share a process.
- Cross-launch visibility through the server's own state (caches, frecency) is the point.

## Alternatives rejected

- **Always share, or share by default with an opt-out:** breaks servers with per-session state,
  silently.
- **A per-harness setting:** shareability depends on the server, not the harness.
- **Servers run outside the daemon and reached over HTTP:** works today, but moves command,
  environment, and secrets out of agx's configuration.
- **Forwarding server requests to one chosen client:** would leak one launch's model or prompt
  into another's work.
