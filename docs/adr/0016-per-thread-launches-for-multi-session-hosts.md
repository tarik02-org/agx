# 0016. Relay multi-session hosts, giving each thread its directory's resources

Status: accepted.

## Context

Some agents serve many conversations from one process. T3 Code starts one `codex app-server`
and creates every thread through it, each in its own directory. Editors start one ACP agent
(Agent Client Protocol: JSON-RPC over standard input and output) and open sessions that each
name their working directory and MCP servers. A launch resolved once per process gave every
thread the process's directory. The Claude Agent SDK replaces agx's system prompt append with
its own in the first input line.

## Decision

**Thread launches.** A process that serves threads gets a launch without snapshot resources.
The wrapper relays its protocol and, for each request that opens a thread or session, asks the
daemon (`ResolveThread`, `PrepareThreadLaunch`) for a **thread launch** for that directory,
with its own MCP endpoints and grant. Thread launches share their parent's lease and lifecycle
token, are attached with it after a daemon restart, and end with their thread or the process.
`internal/adapters/relay` holds the shared mechanics (copying lines, preparing intercepted
requests off the client loop, matching responses); each protocol is one file of rules.

**Codex app-server** (stdio only). `thread/start`, `thread/fork`, and `thread/resume` get a
thread launch; the relay merges MCP servers (with the grant as a header) and plugin switches
into the request's `config`, keeping keys the host set, and prepends instructions to
`developerInstructions`. `turn/start` disables plugins the thread's directory does not select;
`skills/list` marks them disabled. Subagents share their parent's launch.

**ACP agents.** `acp` is a built-in only definitions run, with an absolute `executable`.
`settings.serve` lists the leading arguments that start the agent's ACP server (`agy acp`), so
one definition serves both the client and a terminal; without it every launch is a server.
`session/new`, `fork`, `load`, and `resume` get a thread launch; everything else passes byte for
byte. Each resource takes the form the agent advertises, and agx never sends a field the agent
did not advertise:

- MCP servers: HTTP entries appended to the client's when the agent supports HTTP, otherwise
  stdio entries running `agx mcp bridge <url>` with the grant in `AGX_MCP_GRANT`.
- Instructions: a system prompt block when advertised (including Antigravity's `_meta`
  extension), otherwise a text block before a new session's first prompt.
- Skills: not deliverable over ACP; a warning per session that selects some.

Only per-version differences (where capabilities live, which methods open sessions) are tables;
an unknown version passes through with a warning. ACP sessions belong to the client and are not
recorded for `agx sessions`.

**Claude Agent SDK.** In `print` mode with stream-json input, the wrapper prepends instructions
to `appendSystemPrompt` of the first `initialize` control request; every other line passes
unchanged.

## Consequences

- Each thread or session gets its own directory's MCP servers and instructions, under its own
  grant.
- Instructions cannot change on `thread/resume` or `session/load`: they live in history.
- Agents without HTTP MCP support still reach agx's endpoints through the bridge.

## Alternatives rejected

- **One launch per process:** every thread gets the host's directory.
- **Disabling every agx plugin in the process's arguments:** Codex then hides agx skills from
  `skills/list`.
- **A plugin hook adding instructions as context:** reaches the model as a message, repeated on
  resume.
- **`coder/acp-go-sdk` types:** drop unknown fields when re-encoding.
- **A full ACP client in agx, or per-agent adapters:** duplicate the editor's job; capability
  negotiation makes per-agent code unnecessary.
