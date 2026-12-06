# 0014. Deliver skills and instructions that MCP servers serve, and follow their changes

Status: accepted.

## Context

An MCP server can serve skills through the MCP Skills extension (SEP-2640): it declares
`io.modelcontextprotocol/skills`, lists skills, and serves each file as a `skill://` resource.
Claude Code loads them; Codex, Pi, and most ACP agents do not, and OpenCode only behind a flag.
A server can also return standing instructions in its `initialize` result, which harnesses
handle unevenly: some truncate them, some never put them in the system prompt. A hub serving a
user's skills and instructions should reach every harness the way agx's own resources do.

## Decision

**Opt-in per server.** `skills: true` on an MCP server makes agx ask it for skills;
`instructions: true` (or `{order: N}`) on an HTTP server makes agx deliver its instructions.
Both are off by default: asking opens a session, and for stdio servers starts a process.

**Skills per harness.** A harness definition's `mcp_skills` is `native` (the harness loads them
over MCP), `materialize` (agx deploys them as native skills), or `none`. Adapters that load MCP
skills default to `native` (Claude Code, ACP); the others to `materialize`.

**Selection reuses scope rules.** A served skill's ID is `<server>/<name>`. Selecting a server
with `skills: true` adds `<server>/*`; rules can add or remove single skills or all of them.
A configured skill with the same ID or native name wins over a served one, and of two servers
the first by ID wins, so no harness shows a name twice and a hub can replace local skills one by
one. Native names are not prefixed. Selecting a server with `instructions: true` selects the
instructions entry `<server>/instructions`, sorted by its `order`, which rules can remove.

**Fetched through the launch's endpoints.** Fetches use a launch's own endpoint of the server,
so its credentials, inputs, and launch context apply. Results are cached per server definition
(and per launch context sent) under `<cache>/mcp-skills` and `<cache>/mcp-instructions`. A
launch uses the cache; one finding it older than five minutes refreshes in the background, and
only a server never fetched makes preparation wait, at most five seconds. A failing server is
skipped and reported by `explain` and `doctor`. Fetched skills become path skills in a copy of
the launch's configuration, so every delivery path works unchanged.

Skill files are checked against their digest and size; a skill over 512 files or 16 MiB, or
with a file outside its directory, fails the fetch, which keeps the last good skills.

When agx delivers a server's instructions, it asks for them in full (`X-Agx-Instructions:
full`) and strips them from the `initialize` responses the harness sees, so they arrive once.

**Following changes.** The daemon holds one notification stream per server definition that
running launches materialize skills or instructions from, opened through one of those launches'
endpoints and moved when that launch ends: `subscriptions/listen`, else the GET stream of an
initialized session. `resources/list_changed` and `resources/updated` for `skill://` URIs start
a fetch after a 250 ms settle; a dropped stream reopens with backoff. The five-minute refresh
remains the fallback.

## Consequences

- Resource leases take new skills at the next reconciliation (ADR 0011); a process launch keeps
  the skills it started with.
- Fetched files arrive without permission bits, so scripts are not executable.
- Unchanged content writes nothing new: skill directories are named by content.

## Alternatives rejected

- **Prefixing native names with the server:** instructions refer to skills by name, and the hub
  is meant to take over local skills.
- **Fetching on every launch, or a stream per launch:** a launch should not wait on the network,
  and per-launch streams multiply connections.
- **Querying every server that declares the extension:** cost, and skills appearing unannounced.
- **Waiting for `notifications/skills/list_changed`:** the final extension does not define it.
