# 0007. Integrate harnesses through adapters with optional capabilities; expose definitions as shims

Status: accepted.

## Context

Every harness takes skills, instructions, MCP servers, and settings differently: Codex through
`-c` overrides and a local plugin marketplace, Claude Code through a plugin directory,
`--mcp-config`, and `--settings`, Pi through `--skill` paths and a generated extension. Some
consumers are not processes agx starts at all (the OpenCode plugin), and some processes serve
many conversations (Codex app-server, ACP agents). Tools that start agents for the user
(editors, desktop apps, orchestrators) only let the user set a binary path.

## Decision

**Adapters.** Each built-in harness is a Go package under `internal/adapters/`. The base
interface only names the consumer; everything else is an optional capability the adapter
implements when its harness needs it:

| Capability                                   | Purpose                                                     |
| -------------------------------------------- | ----------------------------------------------------------- |
| `Launcher`                                   | modes, classification, executable, directory, arguments     |
| `ClientLauncher`                             | start a native client whose own integration takes resources |
| `SessionStore`, `Resumer`, `SessionAssigner` | list, resume, and pre-assign native sessions                |
| `Threads`                                    | relay a process that serves many threads (ADR 0016)         |
| `SettingsAdapter`, `NativeSettingsMerger`    | deliver native settings (ADR 0006)                          |
| `Installer`, `Forwarder`, `Doctor`           | native installation, caller variables, `agx doctor` checks  |
| `MCPSkillsLoader`                            | the harness loads MCP-served skills itself (ADR 0014)       |
| `LeadingArgumentsAdapter`                    | definition arguments go after a leading subcommand          |

`internal/adapters` holds these interfaces, the registry, and what adapters share: the launch
plan (`Build`), compiled artifacts, native MCP server names, TOML encoding, and executable
lookup. `internal/adapters/builtin` is the one explicit list of adapters; nothing registers
through `init`. Configuration cannot import adapters, so it receives a `config.Builtins` value
(names, modes, settings rules) built from the registry.

**Argument order is shared.** An adapter returns only its managed prefix; `Build` appends the
definition's groups and the caller's arguments, the same for every harness.

**The wrapper finds the executable**, not the daemon: a configured absolute path, else the
caller's `PATH`, skipping agx itself and the shim directory. The daemon's `PATH` is that of
whichever shell first started it and would ignore per-project mise or Nix shells. On Windows
only `.exe` files qualify, since Go cannot pass arguments to batch files safely. The wrapper
sets `AGX_WRAPPER_PID`, and an agx started directly by that wrapper refuses to wrap itself.

**Shims.** `agx shims install` creates one executable per harness definition in an agx-owned
directory (`$XDG_DATA_HOME/agx/shims`, `%LOCALAPPDATA%\agx\shims` on Windows). A shim is a
symlink to agx on Unix, which dispatches on the name it was invoked as. On Windows it is a copy
named `<name>.exe` that hands off to the agx recorded in `agx-target` beside it. A shim targets
the stable path agx was invoked through (such as a Nix profile link) rather than a versioned
store path. `install` makes the directory hold exactly the current definitions' shims.
Built-in names get no shim, so native executables are never shadowed.

## Consequences

- Adding a harness means adding a package and listing it; mode validation, help, and the
  schema's mode enum derive from the registry.
- Adapters carry no stubs for what their harness does not need.
- Any tool that accepts an agent binary path can run an agx definition.
- OpenCode is a `ClientLauncher`: `agx opencode` starts the client, and its plugin takes
  resources through a resource lease (ADR 0011).

## Alternatives rejected

- **Harness names in shared code:** every new harness touches every layer.
- **A declarative adapter written in configuration:** deferred until a harness needs one.
- **Resolving the executable in the daemon:** wrong `PATH`.
- **Hard links or scripts as shims:** a hard link keeps the old build after an update; scripts
  change signals and quoting. One kind per platform needs no manifest.
- **Shims for built-in names:** shadowing native executables is deferred.
