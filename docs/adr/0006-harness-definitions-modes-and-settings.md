# 0006. Define harnesses by extending built-ins, with mode-scoped arguments and native settings

Status: accepted.

## Context

Users run the same harness in several setups: Codex against a model gateway, Claude Code with
its own permissions for work. Native CLIs accept different flags per invocation (Codex's
`app-server` rejects `--profile`), and a harness's own settings are written in its own schema
(TOML for Codex, JSON for Claude Code). Hand-quoting TOML or JSON inside YAML arguments could
not be extended by a derived definition, and a provider named on the command line had to exist
in the user's own `config.toml`.

## Decision

**Built-ins and definitions.** The built-in harnesses are `codex`, `claude`, `pi`, `opencode`,
and `acp`. `harnesses:` defines more, each with a `base` naming a built-in or another
definition; cycles are rejected and names cannot shadow agx commands. `agx <name>` and
`agx run <name>` launch them. A definition sets `executable` (absolute), `args`, `environment`,
`settings`, `mcp_skills`, `add`/`remove`, and the launcher fields `hidden`, `display_name`, and
`enabled`. Package manifests cannot define harnesses.

**Modes.** Each adapter classifies an invocation into one fixed mode:

| Built-in | Modes                                              |
| -------- | -------------------------------------------------- |
| codex    | interactive, exec, resume, app-server, passthrough |
| claude   | interactive, print, resume, passthrough            |
| pi       | interactive, print, rpc, resume, passthrough       |
| opencode | interactive, resume, passthrough                   |
| acp      | acp, passthrough                                   |

`args` is a flat list or a list of `{values, modes}` groups; a group without modes applies in
every mode except `passthrough`. Passthrough commands (login, help, version) get no managed
resources.

**Extension.** A child layers over its parent: `executable` is replaced, argument groups follow
the parent's, environment keys are replaced one by one, and `add`/`remove` apply from the
built-in down. Across fragments, single-valued fields and each environment key may be set once,
argument groups append, and `override: true` replaces the definition.

**Native settings.** `settings` is a free-form map in the harness's own schema, delivered per
launch without touching the user's files:

- **Codex:** one `-c path=value` per leaf, TOML-encoded by agx, so a leaf merges with the user's
  table. Paths agx manages itself (`mcp_servers.agx*`, `plugins.*@agx-managed`) are rejected.
- **Claude Code:** one generated file passed as `--settings`, above user and project settings;
  `--settings` in a definition's `args` is rejected.
- **ACP:** only `serve`, the leading arguments that start the agent's ACP server (ADR 0016).
- **Pi and OpenCode:** no per-launch override exists that leaves user files alone, so
  `settings` is a validation error.

Settings deep-merge along the base chain (maps by key, scalars and lists replaced, `null`
removes). They accept only `!file`, so they never hold secrets and can be shown in full;
credentials go in `environment` and settings name the variable (Codex `env_key`).

**Selection.** A definition's `add`/`remove` apply after every scope, and scope rules may filter
by harness, so resolution always takes a harness.

## Consequences

- A definition is self-contained: `codex-cpa` carries its provider in `settings`.
- Argument order is fixed: settings, agx's own resource arguments, the definition's `args`,
  then the caller's. A user's own `-c` still overrides a setting.
- agx validates settings only where it must (reserved Codex paths, encodability); the harness
  validates the rest when it starts.

## Alternatives rejected

- **A `profiles:` section:** duplicates executable selection.
- **Unconditional arguments:** break modes that reject them.
- **Typed fields such as `model:`:** every harness shapes them differently; agx would chase each
  schema.
- **Writing the harness's own configuration files or a separate harness home:** races with the
  harness, and splits authentication and history from the user's normal setup.
- **Validating settings against vendored schemas:** stale with each harness release.
