# 0009. Serve MCP servers through daemon-owned endpoints per launch; log in interactively with OAuth

Status: accepted.

## Context

Harnesses each start their own stdio servers and keep their own MCP credentials. To define a
server once, keep credentials out of harnesses, and still let each harness see each server's
native tools, something has to sit between the harness and the server. Every supported harness
speaks MCP over HTTP natively. Many remote servers use OAuth, following the MCP authorization
specification, and refresh tokens rotate.

## Decision

**One endpoint per launch and server.** The daemon serves `/launch/<id>/mcp/<server>` on its
loopback listener for each MCP server a launch selects, plus `/launch/<id>/mcp/agx` for the
built-in server (ADR 0015). Separate endpoints keep each server's identity, tools, and
instructions; tools, resources, prompts, notifications, and cancellation pass through. Requests
carry the launch grant as a bearer token; a session ID or URL path authorizes nothing.

- An unknown or expired launch answers 503 with `Retry-After` (its wrapper is about to attach
  it, ADR 0010); a revoked launch or wrong grant 401; a server the launch does not select 403.
- An endpoint holds up to 8 sessions; idle sessions close after 30 minutes.
- A stdio endpoint starts one process per MCP session (unless shared, ADR 0013), with only its
  own environment and directory. Ending one closes its input, terminates it after 2 seconds,
  and kills it after 3, with its process tree (process groups, Job Objects on Windows).
- An HTTP endpoint proxies to the upstream, adding headers and credentials per request. agx's
  own authorization, cookies, `Origin`, and the client's session ID never reach the upstream;
  upstream cookies, redirects, and authentication challenges never reach the harness.
- Tool calls are never retried automatically: the upstream may already have acted.

**Inline auth.** An HTTP server without `auth` uses OAuth on demand (ADR 0004).

**On-demand OAuth.** A `401` whose server advertises protected resource metadata (RFC 9728:
the challenge's `resource_metadata`, else the well-known locations) marks the endpoint as
needing a login, with a diagnostic naming `agx secret login <id>`. agx answers the harness
itself rather than relaying a challenge it could not satisfy. A `401` without such metadata, or
`auth: none`, stays an ordinary failure.

**Interactive login.** `agx secret login` calls the server-streaming `Login` RPC: the first
message carries the authorization URL, the last the outcome. The daemon receives the callback
at `/oauth/callback`, uses dynamic client registration when no client ID is configured, and
sends PKCE and the `resource` parameter. Ending the stream cancels the attempt; a new login for
the same secret replaces it. The CLI opens the browser unless `--no-browser`.

**Refresh.** The daemon refreshes tokens on use, one at a time per credential, with a
30-second bound that callers' cancellation does not cut short. A refused refresh token backs
off (1 to 30 minutes) before it is tried again. A credential is bound to its server's origin;
a different origin is refused. Shutdown waits for refreshes in flight and stores their result.
A login or logout resets the server's endpoints so sessions reconnect with the new credential.

## Consequences

- Credentials never reach the harness; the harness holds only the launch grant.
- The daemon is a single point of failure for MCP; ADR 0010 makes restarts survivable.
- `agx secret login` blocks until the flow finishes; Ctrl-C aborts it.

## Alternatives rejected

- **Per-server stdio connector processes for each harness:** a process per server per
  harness, and credentials spread among them.
- **A merged catalog with generic `search_tools`/`call_tool`:** hides native tools from the
  harness (the built-in server adds this only for servers a launch lacks).
- **Relaying the upstream's OAuth challenge to the harness:** harnesses cannot complete it.
- **A detached login returning at once:** leaves the user polling `agx secret status`.
- **Retrying failed tool calls:** not idempotent.
