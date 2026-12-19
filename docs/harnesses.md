# Harnesses

A harness is a coding agent that consumes agx configuration. agx can launch **Codex**
(`codex`), **Claude Code** (`claude`), and **Pi** (`pi`). You can define your
own variants of them with extra arguments, environment, and resources.

**OpenCode 2** (`opencode`) consumes configuration through a
[native Effect plugin](../packages/opencode/README.md). OpenCode starts its own
server and owns its conversations. `agx opencode` starts its native client; the
plugin supplies resources and publishes sessions for the launcher. Harness
definitions can set the native client's executable, arguments and environment;
set the plugin's `harness` option to the same definition name so its sessions
resume with that configuration.

**ACP agents**: any agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com), such as `opencode acp`,
through a definition based on `acp`. Each session the client starts gets the
resources of its own directory. See [ACP agents](#acp-agents).

## Launching

```sh
agx codex
agx claude --print 'Review the current change'
agx pi --mode rpc
agx opencode                    # requires the native AGX plugin
agx codex-work                   # a harness definition of yours
agx run codex-work -- --help     # the same, by name
```

Everything after the harness name goes to the harness unchanged, as do standard
input and output, exit codes, and Ctrl-C. agx options such as `--config` go
before the harness name. agx's own messages go to stderr, so protocol modes
(`codex app-server`, `pi --mode rpc`, `claude --print --output-format
stream-json`) stay clean.

Each launch gets the resources selected for the current directory:

- **Instructions** are added to the system prompt (Codex
  `developer_instructions`, Claude `--append-system-prompt-file`, Pi
  `--append-system-prompt`). Your project's own `AGENTS.md` or `CLAUDE.md`
  still load as usual.
- **Skills** appear under their names: `agx:<name>` in Claude Code,
  `<name>` in Pi, and as a plugin per skill in Codex.
- **MCP servers** appear as `agx-<id>`, for example `agx-github`. The harness
  talks to them through the agx daemon, which holds their credentials. Every
  managed launch also gets the built-in [`agx` server](mcp.md#the-built-in-agx-server)
  for resource discovery, configuration edits and temporary MCP attachments.

Codex's `-C`/`--cd` changes the directory agx resolves resources for.

### Commands without managed resources

Help, version, login, and other management commands of the harness (for
example `agx codex --version`, `agx claude mcp list`, `agx codex login`) run
the harness directly without managed resources. The daemon resolves the harness
definition's `environment` and its arguments for the `passthrough` mode,
so the environment's `!env` and `!secret` values must resolve for these
commands too.

### Which executable runs

agx finds the harness on the `PATH` of the shell you launch from, skipping agx
itself and its shims. That means per-project tool versions from mise, direnv,
or a Nix shell are respected: `agx codex` runs the `codex` that `codex` would.

To pin a specific binary, set `executable` to an absolute path (`~/` allowed):

```yaml
harnesses:
  codex:
    executable: ~/.local/bin/codex
```

## Harness definitions

Configuring a built-in name customizes it; any other name defines a new harness
based on one:

```yaml
harnesses:
  claude:
    add:
      skills: [review] # every Claude launch, in every directory

  codex-work:
    base: codex
    args: [--profile, work]
    environment:
      CODEX_HOME: /Users/me/.codex-work
      OPENAI_API_KEY: !secret work-openai
    add:
      mcp: [jira]
    remove:
      skills: [personal-notes]
```

Each definition becomes a command: `agx codex-work`. To run it as plain
`codex-work` from any shell or tool, install [shims](#shims). Create one from
the command line with:

```sh
agx harness add codex-work --base codex --env 'OPENAI_API_KEY=!env WORK_OPENAI_KEY' -- --profile work
```

| Field           | Meaning                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `base`          | the harness this one extends: a built-in or another definition                                                            |
| `executable`    | absolute path of the binary; default: found on `PATH`                                                                     |
| `args`          | arguments placed before the ones you type                                                                                 |
| `environment`   | environment variables for the harness                                                                                     |
| `settings`      | the harness's own settings, see [Settings](#settings)                                                                     |
| `add`, `remove` | resources for every launch of this harness, applied after directory rules                                                 |
| `hidden`        | `true` leaves the harness out of the [launcher](sessions.md)'s new-session list                                           |
| `display_name`  | the name shown to people in place of the harness name; default: the name                                                  |
| `enabled`       | `false` keeps the definition but stops it launching, see [Disabling](#disabling-harnesses)                                |
| `mcp_skills`    | `native`, `materialize` or `none`: how launches get [MCP servers' skills](skills-and-packages.md#skills-from-mcp-servers) |

A definition inherits from its base: arguments add up (base first),
`environment` and `settings` merge key by key, and `executable` and `mcp_skills` are replaced;
`hidden`, `display_name` and `enabled` are not inherited. Names cannot clash with agx commands
such as `install`.

### Arguments per mode

agx sorts every launch into a mode, so arguments can apply only where they make
sense:

| Harness | Modes                                                        |
| ------- | ------------------------------------------------------------ |
| codex   | `interactive`, `exec`, `resume`, `app-server`, `passthrough` |
| claude  | `interactive`, `print`, `resume`, `passthrough`              |
| pi      | `interactive`, `print`, `rpc`, `resume`, `passthrough`       |
| acp     | `acp`, `passthrough`                                         |

For example, `codex exec …` is `exec`, `claude -p …` is `print`, and `claude
--resume …` is `resume`; help, version, and login commands are `passthrough`.

`args` is either a flat list, used for every mode except `passthrough`, or a
list of `{values, modes}` groups:

```yaml
harnesses:
  codex-cpa:
    base: codex
    args:
      - values: [--search] # every mode except passthrough
      - values: [--profile, cpa]
        modes: [interactive, exec, resume] # only these modes
```

### Settings

`settings` holds the harness's own configuration, written in YAML with the keys
of Codex's `config.toml` or Claude Code's `settings.json`. agx passes it to
every launch of the definition without touching your files:

```yaml
harnesses:
  codex-cpa:
    base: codex
    environment:
      CPA_API_KEY: !secret cpa-key
    settings:
      model_provider: cpa
      model_reasoning_effort: high
      model_providers:
        cpa:
          name: CPA
          base_url: http://127.0.0.1:8317/v1
          env_key: CPA_API_KEY # Codex reads the key from this variable
          wire_api: responses

  claude-work:
    base: claude
    settings:
      model: opus
      permissions:
        allow: ["Bash(npm test:*)"]
        deny: ["Read(./.env)"]
```

- **Codex** gets one `-c key.path=value` per setting, before agx's own
  overrides and the definition's `args`. A setting merges with the table your
  `config.toml` has at that path, so `model_providers.cpa` above keeps any
  other keys you set there. Your own `-c` and the definition's `args` win
  over a setting of the same key. The native MCP server names `agx` and
  `agx-*`, and skill plugins under `@agx-managed`, are reserved; definitions
  cannot put settings at those paths.
- **Claude Code** gets the settings as a file passed with `--settings`, which
  applies above your user and project settings for that session only. Lists
  such as `permissions.allow` add to the ones in your files. Use `settings`
  or `--settings` in `args`, not both. A `--settings` typed at launch, such
  as an Agent SDK host's, merges over the definition's settings the same way
  Claude Code merges its own files, since Claude Code keeps only the last
  `--settings` it is given.
- **Pi** has no way to take settings per launch; use flags such as
  `--provider`, `--model`, and `--thinking` in `args`.

agx does not check the keys; the harness does when it starts. `agx doctor`
runs Codex once with each definition's settings to report what Codex rejects,
such as a model provider it cannot find. `agx explain --harness <name>` shows
the settings a definition ends up with and the line that set each one.

A definition's settings merge over its base's key by key; `null` removes an
inherited key, and a list replaces the inherited one. `!file` reads a value
from a file. `!secret` and `!env` are not allowed, because Codex gets settings
as process arguments that other processes can read: put the secret in
`environment` and name the variable in settings, as `env_key` does above.

### Environment and secrets

`environment` values are literal strings, or tags resolved at each launch:

```yaml
environment:
  REGION: eu
  API_KEY: !secret cpa-key # a configured secret
  TOKEN: !env WORK_TOKEN # from the shell you launch from
  PROMPT: !file ./prompt.txt # a file's contents
```

`args` accept literal strings and `!file`. Put secrets and environment
variables in `environment`: `!secret` and `!env` are rejected in `args`, since
command lines are visible to other processes.

agx does not expand `~` or `$VAR` in `args` or `environment` values; the
harness gets them exactly as written. Names starting with `AGX_` are reserved.
See [Secrets](secrets.md) for the tags and secret kinds.

### Hiding harnesses from the launcher

When you only use a harness through definitions, such as Codex through a
gateway, hide the built-in so the launcher offers just the definitions:

```yaml
harnesses:
  codex: { hidden: true }
  codex-cpa:
    base: codex
    settings: { model_provider: cpa }
```

A hidden harness still runs by name (`agx codex`, or a `codex` link), and its
sessions still appear in the launcher and resume with it.

### Disabling harnesses

A configuration shared between machines can define a harness that one of them
should not offer. `enabled: false`, set in a fragment only that machine loads,
keeps the definition and stops it launching:

```yaml
harnesses:
  codex-cpa: { enabled: false }
```

A disabled harness has no `agx <name>` command, no shim and no launcher entry,
and launching it by name fails. `agx install` and `agx doctor` skip it. Its
sessions stay listed but do not resume until it is enabled again. Definitions
based on it are not disabled with it, so disabling a built-in leaves its
variants launchable.

### Display names

`display_name` gives a harness a name for people: the launcher shows it beside
the harness name, and `agx harness list --json` reports it as `display_name`
for tools that list harnesses, such as an editor's provider picker. Without
one it is the harness name. Commands, shims and scope rules keep using the
name.

```yaml
harnesses:
  codex-cpa:
    base: codex
    display_name: Codex CPA
```

## Shims

A shim is a link named after a harness definition that runs agx as that
definition, so `codex-work` works in any shell, editor, or tool that expects a
plain executable.

```sh
agx shims install       # make the shim directory match your definitions
agx shims list          # show the shims and their state
agx shims remove        # delete the shim directory
```

Shims go to `~/.local/share/agx/shims` (`%LOCALAPPDATA%\agx\shims` on Windows).
Add that directory to your `PATH`; `install` and `list` warn when it is missing
or when another program with the same name comes first. Run `agx shims install`
again after adding or removing definitions. Built-in harnesses get no shim. The
directory is agx's: `install` removes any other file in it. When no daemon runs
and starting one is disabled, `install` cannot see definitions from local
configuration: it adds the shims of the configuration files' definitions and
keeps every other shim.

Any link to agx named after a harness works the same way, built-ins included:
a `codex` link to agx, earlier on `PATH` than Codex itself, runs `agx codex`.
agx then finds the native executable by skipping every path to agx itself, or
uses `harnesses.codex.executable` when set. Package managers such as Nix can
install these links themselves instead of running `agx shims install`;
`agx doctor` accepts definitions that `PATH` already runs as agx this way.

On Unix shims are symlinks; on Windows they are copies of agx named
`<name>.exe` that run the agx recorded beside them, so they keep working after
agx updates.

## Harness-specific notes

### Codex

- Codex loads skills only as plugins, so agx registers a local plugin
  marketplace and installs each selected skill as a plugin. `agx install` does
  this, and a Codex launch that finds a plugin missing installs it first.
- Only skills that some rule or harness definition selects become plugins.
  Codex also enables installed plugins when you run it without agx, so a
  package's other skills stay uninstalled until you select them.
- A definition can set `CODEX_HOME` in `environment` to give its launches their
  own Codex configuration; agx installs plugins there.
- When Codex plugins are turned off (`features.plugins = false`), launches warn
  and start without skills; instructions and MCP servers still work.
  `-c features.plugins=true` in a definition's `args` turns them back on for it.
- `agx codex app-server` over stdio (as T3 Code uses it) gives each thread the
  resources of that thread's own directory.

### Claude Code

Claude Code driven by the Agent SDK (`--input-format stream-json`) still gets
agx's instructions, combined with the host's own system prompt additions.

### ACP agents

`acp` is a base for agents that speak the Agent Client Protocol on standard
input and output. ACP agents share no executable name, so a definition names
the agent's absolute `executable`. When the executable is also a terminal
agent, `settings.serve` lists the leading arguments that start its ACP server:
launches that begin with them are relayed, and any other launch runs the agent
unchanged, without agx resources. Without `serve`, every launch is relayed.

```yaml
harnesses:
  agy:
    base: acp
    executable: ~/.local/share/mise/shims/agy
    settings:
      serve: [acp]
```

A client (an editor, T3 Code) then runs `agx agy acp`, or the `agy`
[shim](#shims) with `acp`, as the agent's command, and `agy` in a terminal
still opens the agent itself. With `serve`, the definition's `args` follow the
serve arguments, where the server takes its own flags: `args: [--disable-telemetry]`
runs `agy acp --disable-telemetry …`, and a terminal `agy` gets none of them.
Clients that run the agent without arguments need a definition whose `args`
start the server instead, such as `args: [acp]` without `serve`. agx relays the
protocol
and, for every session the client creates, forks, loads, or resumes, resolves
the resources of the session's `cwd`:

- **MCP servers** are added to the session's own as HTTP servers when the
  agent advertises HTTP MCP support, and otherwise as stdio servers that run
  agx's bridge to them (`agx mcp bridge`), which every version 1 agent accepts.
  A server the client names the same way stays the client's.
- **Instructions** are appended to the session's system prompt when the agent
  advertises a client system prompt, or to the text Antigravity appends to its
  system prompt through its `_meta.antigravity.systemPrompt` extension;
  otherwise they are placed before the first prompt of a new session. Forked, loaded, and resumed sessions already have
  them in their history. An agent that refuses the system prompt it
  advertises, such as one built on an earlier draft of it, is treated as having
  none, with a warning.
- **Skills** have no place in ACP and are not applied; agx warns when a
  session's directory selects some.

Closing or deleting a session, or the agent exiting, ends its MCP access. ACP
protocol versions 1 and 2 are supported; a session of another version runs
without agx resources, with a warning. The launcher does not offer ACP
definitions without `serve`, and their sessions belong to the client, not
`agx sessions`.

### System prompt edits

[System prompt edits](configuration.md#system-prompts) reach each harness
through its own mechanisms:

| Harness                         | Base: append                     | Base: prepend          | Base: replace                         | Base: patch        | Host edits apply to                                                                                                        |
| ------------------------------- | -------------------------------- | ---------------------- | ------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                     | `--append-system-prompt-file`    | captured default       | `--system-prompt-file`                | captured default   | Agent SDK `initialize`: a string `appendSystemPrompt` and a string `systemPrompt`                                          |
| Codex CLI                       | developer instructions           | captured default       | `model_instructions_file`             | captured default   | nothing: no host                                                                                                           |
| Codex app server (`app-server`) | developer instructions           | captured default       | `baseInstructions` of each new thread | captured default   | `developerInstructions`, `application` entries of `additionalContext`, `collaborationMode.settings.developer_instructions` |
| Pi                              | another `--append-system-prompt` | agx's Pi extension     | `--system-prompt`                     | not applied, warns | nothing: no host                                                                                                           |
| ACP agents                      | system prompt append             | not applied, warns     | `override` mode, when advertised      | not applied, warns | the client's `systemPrompt` text blocks                                                                                    |
| OpenCode                        | the plugin adds a part           | the plugin adds a part | the plugin replaces OpenCode's parts  | each OpenCode part | nothing: no host                                                                                                           |

"Captured default" means agx reads the harness's default prompt for the
launch's version and model, applies every base edit to it, and passes the
result as a replacement. Claude Code's model is the launch's `--model`, else
the definition's `settings.model`, else `ANTHROPIC_MODEL`, else `model` in
Claude Code's settings: the launch directory's `.claude/settings.local.json`,
then `.claude/settings.json`, then `settings.json` in `CLAUDE_CONFIG_DIR` or
`~/.claude`; else its default. A capture whose request names another model
warns. Codex's model is `-m`, `-c model=…` (`settings.model` included), the
profile's (`-p`, or `profile` in `$CODEX_HOME/config.toml`), or the top-level
`model` there; a Codex launch naming no model warns and applies only the
appends. Codex prompts are cached per home, profile, provider and
personality, read again after a day (Codex refreshes its catalog), and
rendered as Codex renders them: `personality = "none"` leaves out the
`# Personality` section. A new harness version or model costs one capture,
about a second for Claude Code; a capture that fails is not tried again for
ten minutes. Captures reach the local stub without a proxy.

Host append, prepend and replace change one piece of what a host adds: the
Agent SDK `appendSystemPrompt` (when the request sends none, its string
`systemPrompt`), Codex's `developerInstructions` on `thread/start` and
`thread/fork`, and an ACP client's first text block. Patches apply to every
piece, and an operation misses only when it matches no piece of the request;
on a Codex thread, an operation that matched earlier in the thread never warns,
and one that never matches warns once.

- **Claude Code.** A replaced base prompt drops the memory and session
  guidance sections, which Claude Code adds only to its own prompt. Under the
  Agent SDK, host edits apply before agx adds its instructions; a base
  replacement becomes the request's `systemPrompt` when the host sends none,
  and a host that sends its own string `systemPrompt` keeps it, with a warning.
- **Codex.** Codex has no append to its base prompt, so base appends join the
  developer instructions after agx's instructions. A launch whose arguments or
  `config.toml` (or profile) set `model_instructions_file`, and a host that
  sends its own `baseInstructions`, keep theirs, with a warning.
- **Pi.** A launch that sets `--system-prompt` itself keeps it, and its base
  edits do not apply, with a warning.
- **Resumed sessions keep their prompt.** agx applies no base edits to
  `codex resume` or `codex exec resume`, Codex app-server `thread/resume`, or
  ACP `session/load` and `session/resume`. Claude Code records the prompt a
  session started with; set its own `--system-prompt-snapshot off` in a
  definition's `args` for edits to reach resumed sessions.

### Supported versions

| Harness     | Minimum | Tested with |
| ----------- | ------- | ----------- |
| Codex       | 0.160   | 0.162.1     |
| Claude Code | 2.1.29x | 2.1.300     |
| Pi          | 0.99.0  | 1.2.0       |

Older versions may start but lose skills, instructions, or MCP servers.
`agx doctor` checks the installed versions.

On Windows, harness executables must be `.exe` files.
