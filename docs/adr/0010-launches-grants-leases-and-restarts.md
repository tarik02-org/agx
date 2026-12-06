# 0010. Lease launches with separate credentials, and let them survive daemon restarts

Status: accepted.

## Context

A harness may run for days. During that time the daemon may be restarted, upgraded, or
crash. If launches lived only in daemon memory, any of these would cut every running harness
off its MCP servers, and a newer agx could not replace a busy daemon. At the same time, a
harness must never hold management authority or credentials, and access must end when the
harness exits.

## Decision

**Three authorities.**

- **Management token:** in the private discovery file; every RPC requires it except the few
  that check a launch's own credentials.
- **Lifecycle credential (token):** held by the wrapper or integration; renews and finishes
  one launch.
- **Launch grant:** held by the harness (`AGX_MCP_GRANT`); reaches that launch's MCP
  endpoints and built-in server. Management and lifecycle tokens are removed from the harness's
  environment.

The daemon stores only SHA-256 verifiers of grants and lifecycle tokens.

**Preparing and leasing.** The wrapper has the daemon resolve the snapshot, then calls
`PrepareLaunch` with its snapshot ID, native arguments, executable, and only the environment
inputs the snapshot reads. The daemon rejects a stale snapshot, resolves injected values, builds endpoints, and
returns the plan, the grant, and the lifecycle token. The wrapper starts the harness and renews
the lease (default lease 60 seconds, renewal every 20, `daemon.lease_seconds` and
`daemon.renew_seconds`). Ended or expired launches lose MCP access; an HTTP disconnect alone
does not end a launch. Launch records (start, finish) go through a separate idempotent
`RecordLaunch`, independent of leases.

**The wrapper owns recovery.** It keeps everything a daemon needs to serve its launch: the
launch, its grant and lifecycle token, environment inputs, native arguments, executable, and
active thread launches with their grants. When a renewal finds the daemon does not hold the
launch, it sends `AttachLaunch` under management authorization, and the daemon rebuilds the
launch under the same ID, grant, and token, so the URLs and grant the harness holds stay valid.
Attaching is idempotent.

- Wrappers reread discovery when a call fails and every second between renewals. A wrapper
  that finds discovery of a daemon that no longer answers starts the next daemon, unless an
  external service manager owns the daemon (`daemon.managed`).
- The next daemon binds the previous port when free (from leftover discovery, or the port saved
  in `state.db`).
- Revoked launches are saved for a week and never come back; their endpoints answer 401.
- An attached launch gets the MCP servers its directory selects now (ADR 0011).
- Upstream MCP sessions do not survive; clients open new ones.

**Draining.** A stopping daemon refuses new launches, attachments, tool calls, and MCP sessions
with a retryable error marked `Agx-Daemon-Stopping`, lets requests in flight finish for 10
seconds (`--timeout`), lets stdio servers exit, stores refreshed OAuth tokens, and removes
discovery last. `agx daemon stop --force` revokes every launch instead. A daemon under an
external service manager (`daemon.managed`) can be asked to exit with status 75 so the manager
restarts it.

## Consequences

- Upgrading agx replaces the daemon while harnesses keep running.
- Until a launch is attached (normally within a second), its endpoints answer 503.
- If the saved port is taken, harnesses lose their endpoint URLs until relaunch.
- A wrapper that dies abruptly leaves an unfinished record; its lease simply expires.

## Alternatives rejected

- **Saving launches with token verifiers in the daemon's state:** two recovery paths, and a
  daemon killed before saving lost its launches anyway.
- **Storing environment inputs encrypted on disk:** puts secrets on disk while the wrapper that
  supplied them still runs.
- **Authorizing `AttachLaunch` by the lifecycle token alone:** the daemon cannot verify a token
  it never saw, so any local process could create launches with the owner's credentials.
- **Re-initializing upstream sessions behind an unknown session ID:** the client's capabilities
  are unknown.
- **Closing the listener at once on stop:** callers could not tell a refusal from a crash.
