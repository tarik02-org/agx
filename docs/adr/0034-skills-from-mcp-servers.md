# Deliver skills MCP servers serve to harnesses that cannot load them

Status: accepted.

An MCP server can serve skills through the MCP Skills extension (SEP-2640): it declares
`io.modelcontextprotocol/skills` among its capabilities, lists skills with `skills/list`, and
serves each file as a `skill://` resource. Claude Code loads them over its own MCP connections.
Codex 0.172.0 and Pi 1.6.0 do not; OpenCode 2.4.2 does only behind its experimental `mcp_skills`
flag; ACP gives agx no way to deliver skills at all. A hub that serves a user's skills should
reach every harness the way agx's own skills do.

## Opt-in per server

`skills: true` on an MCP server definition (or `agx mcp add --skills`) makes agx ask it for
skills. It is off by default: asking means opening a session at launch, and a stdio server would
start a process just for that. A server that does not declare the extension is reported, not
retried before the next refresh.

## Per harness: native, materialize or none

`mcp_skills` on a harness definition says how its launches get these skills: `native`, the
harness loads them over MCP itself; `materialize`, agx deploys them as native skills; `none`,
agx gives it none. Definitions inherit it along their base chain, like `executable`. Adapters
that load MCP skills (`MCPSkillsLoader`) default to `native`: Claude Code, which would otherwise
show each skill twice, and ACP, whose agents receive the MCP servers and load what they support.
Every other built-in defaults to `materialize`. `none` only stops agx: a harness that loads MCP
skills natively still does, since hiding the extension would mean rewriting the server's
traffic.

## Selection reuses scope rules

A materialized skill's ID is `<server>/<name>`, so `add` and `remove` lists of scopes, harness
definitions and bundles select it like any skill, per directory and harness. Selecting a server
with `skills: true` adds `<server>/*`, every skill it serves, at the place the server was
added; `<server>/*` is the one addition to selection lists, for adding or removing them all.
Rules apply in resolution order, and the last one naming a skill decides. A skill reference is
checked against configuration only: the server must be defined with `skills: true`, and the
name must be a valid skill name. Which skills exist is known only once the server answers.

A configured skill with the same ID or native name wins over a served one, and of two servers
serving one name the first by ID does, so no harness shows a name twice. This lets a hub
replace local skills one by one: removing the local skill lets the hub's take its place.
Native names are not prefixed with the server: `$review` keeps working when `review` moves to
the hub.

## Fetched through the launch's own endpoints

A launch fetches through its own endpoint of each server, so its directory's selection, the
server's credentials and the launch's inputs apply as for the harness's own calls. The daemon
keeps what it fetched in the cache, an entry per server definition and a directory per
distinct skill content. A server asking for launch context gets an entry per context it is sent,
without the session: it may serve each directory, repository or harness other skills, and an
entry per launch would fetch on every launch. Launches use the cache; a launch finding it older
than five minutes, or empty, fetches again in the background. Only when a server was never fetched does preparing a
launch wait, at most five seconds. A server that fails or needs a login is skipped: launches go
on with the skills fetched last, and `agx explain` and `agx doctor` report why. Resource leases
take skills as fetches complete, as they take other changes (ADR 0033); a process launch keeps
the skills it started with.

Fetched skills become path skills pointing at their cache directory, in a copy of the launch's
configuration. Everything that delivers skills then works unchanged: plugin directories for
Claude Code and Pi, Codex plugins, resource lease content.

## Files

Every file a skill lists is read as a resource and checked against its digest and size; a skill
over 512 files or 16 MiB, with a file outside its directory, or whose name is not its
directory's fails the fetch, which keeps the last good skills. A skill whose resources are
`dynamic` publishes no file list and gets its `SKILL.md` alone. Files arrive without permission
bits, so scripts are not executable.

## Considered options

- Prefixing native names with the server (`hub:review`, as OpenCode names them). Rejected:
  instructions refer to skills by name, and the hub is meant to take over local skills.
- Fetching on every launch, or holding sessions open for `notifications/skills/list_changed`.
  Rejected for now: a launch should not wait on the network, and a session per server per
  launch held only for notifications costs more than a five-minute refresh. Subscribing is
  the next step if refreshes prove too slow.
- Querying every selected server that declares the extension. Rejected for the cost above and
  because skills from a server would appear unannounced beside the user's own.
- A selection form for skills of all servers, or globs beyond `<server>/*`. Not needed:
  `<server>/<name>` and `<server>/*` cover per-skill and per-server choices.
