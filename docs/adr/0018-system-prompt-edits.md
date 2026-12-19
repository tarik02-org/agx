# 0018. Edit harness system prompts: append, prepend, replace and patch, from a captured default

Status: accepted.

## Context

Instructions only append to a harness's system prompt. People also want to remove or rewrite parts of the
harness's own default prompt (Codex's personality section, Claude Code's tone rules), and of what a host such as
T3 Code adds to it (an Agent SDK `appendSystemPrompt`, Codex app-server developer instructions). Harnesses expose
uneven mechanisms: every one appends, most replace, none prepends or patches, and only Pi and OpenCode hand a
plugin the finished prompt. Codex and Claude Code can be given a whole replacement, so patching them means
knowing the default text first. Their defaults depend on the harness version and the model. Codex's text is in its
model catalog (`codex debug models`). Claude Code's can be read only from the request it sends, and with
`--exclude-dynamic-system-prompt-sections` the only machine-specific part, the memory path, moves out of it.

## Decision

**A system prompt edit** is a resource kind (`system_prompts` in configuration, `system_prompt` in agx hub)
selected like instructions: scopes, bundles, a harness definition's `add`/`remove`, and agx hub rules. It has a
`target` (`base`: the harness's default prompt; `host`: what a host application adds), a `mode` (`append`,
`prepend`, `replace`, `patch`), text for the first three, a `patch` of operations, an `order`, and `on_miss`.

**Patch operations** are literal and line-oriented, so agx (`internal/sysprompt`) and agx hub and the OpenCode
plugin (`packages/system-prompt`) apply them alike; both pass `packages/system-prompt/test/cases.json`:
`remove_section` (a Markdown heading line through the next heading of its level or higher, outside code
fences), `replace` (`match`, `with`, `all`), `insert_before`/`insert_after` (`anchor`, `text`). No regular
expressions: Go's and JavaScript's differ. An operation that finds nothing is a miss: `on_miss: warn` (default)
skips it and warns once per launch or thread, `skip` leaves the whole edit out.

**Edits apply in order** (`order`, then ID) to their target's text. Append and prepend join with a blank line. A
replace discards what came before it.

**The base target goes through the harness's own mechanisms** (`sysprompt.PlanBase`): edits that only append use
its native append, keeping its dynamic sections; a replace needs no default; anything else reads the captured
default and passes the result as a replacement. Without a default, only the appends apply and the launch warns.

**Captured defaults** are kept under `<cache>/system-prompts`, keyed by harness, version and model. Claude Code's
are captured by running it once (`-p`, `--exclude-dynamic-system-prompt-sections`, the launch's model) against a
local stub API that records the request and answers an error. Codex's are read from `codex debug models` for the
launch's model. Pi, OpenCode and ACP agents have none: Pi and ACP agents take append and replace (prepend for Pi,
through its extension); OpenCode's plugin edits the finished prompt itself.

**The host target** is the text a host sends: the Agent SDK `initialize` `appendSystemPrompt` and a string
`systemPrompt`; Codex app-server `developerInstructions` on `thread/start`/`thread/fork`, the `application`
entries of `turn/start`/`turn/steer` `additionalContext`, and `collaborationMode.settings.developer_instructions`;
an ACP client's `systemPrompt` text blocks. Host append, prepend and replace change one piece: the Agent SDK
`appendSystemPrompt` (else its string `systemPrompt`), Codex's `developerInstructions` on `thread/start`/`thread/fork`,
an ACP client's first text block; patches apply to every piece, and an operation misses only when it matches no piece
of the request (on a Codex thread, nor any piece before). agx's instructions are added after
host edits.

**Resumed threads keep their prompt.** History is history: agx does not re-send base edits on `thread/resume` or
`session/load`, nor turn off Claude Code's recorded prompt. A user who wants new edits on resume sets the harness's
own switch (`--system-prompt-snapshot off`) in a definition.

**agx hub** serves a session's selected edits as the MCP resource `agx-hub://system-prompts`, and takes captured
defaults through the tool `hub_put_system_prompt`; both only for sessions that send `X-Agx-System-Prompts: 1`,
which agx's own fetch sessions do. An HTTP MCP server with `system_prompts: true` in agx configuration is read
like `instructions: true` (ADR 0014): through a launch's endpoint, cached, refreshed in the background. A launch
that captures a default pushes it to those servers. The web app lists captured defaults and previews a resource's
edits against one.

## Consequences

- A base replacement in Claude Code drops its memory and session-guidance sections, which Claude Code adds only
  to its own prompt.
- A new harness version or model needs one capture, about a second for Claude Code.
- Patches anchored on text the harness or host rewords stop matching; misses warn instead of failing launches.
- A captured prompt is the harness's text; agx hub stores it per organization, without user paths.

## Alternatives rejected

- **Asking the model for its prompt verbatim:** paraphrases, truncates and refuses; patches need exact text.
- **Regular expressions in patches:** two engines would disagree.
- **A non-MCP HTTP route for pushes:** agx's daemon already holds an authenticated MCP session per server.
- **Re-applying edits on resume:** costs a cache miss per resume and rewrites history the harness keeps.
