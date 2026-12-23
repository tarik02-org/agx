# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org);
before 1.0.0, a breaking change raises the minor version. One version covers agx and agx hub.
From 0.3.0 each release's entry is written from the changesets of the pull requests it
contains, under the version pull request; before it, release-please wrote them from pull
request titles. See [Releasing](docs/development/releasing.md).

## [0.4.1](https://github.com/tarik02-org/agx/compare/v0.4.0...v0.4.1) (2026-12-23)

### Patch changes

- The agx hub menu on narrow screens fills its panel instead of stopping short of the right edge. ([#119](https://github.com/tarik02-org/agx/pull/119))

## [0.4.0](https://github.com/tarik02-org/agx/compare/v0.3.1...v0.4.0) (2026-12-22)

### Minor changes

- agx hub keeps memories for your agents: notes scoped to a repository, a named context, a directory, a client or everywhere, shared by every harness once you turn memory on, with a Memory page, undo and a skill to tidy them. Dialogs keep their Save button in a footer, beside Cancel, instead of next to the close button. ([#118](https://github.com/tarik02-org/agx/pull/118))

### Patch changes

- OAuth scopes are edited as chips, offering offline_access, openid and the scopes the server advertises. ([#115](https://github.com/tarik02-org/agx/pull/115))
- Saving a skill in agx hub opens a small popover on the Save button, and its message is optional. Entering a connection's token takes one line, and the connection menu no longer wraps its items. ([#117](https://github.com/tarik02-org/agx/pull/117))

## [0.3.1](https://github.com/tarik02-org/agx/compare/v0.3.0...v0.3.1) (2026-12-16)

### Patch changes

- agx hub: UI stabilization — the Rules Flow tab also draws what rules for other contexts would turn on (faded with dashed edges, shown by default and hidden via Unmatched); Connections is always listed in the sidebar; `/connections` header, card header vertical alignment, and Settings duplicate Workspace mode card are fixed; explanatory descriptions on dialogs, cards, sections, and fields live in `(i)` info tooltips beside their titles/labels; and `/approvals` separates pending action cards from compact expandable history rows with structured argument previews. ([#112](https://github.com/tarik02-org/agx/pull/112))

## [0.3.0](https://github.com/tarik02-org/agx/compare/v0.2.3...v0.3.0) (2026-12-13)

### Major changes

- The state database starts over from one squashed schema: a `state.db` of agx 0.2 is refused with a message naming the file. Export local configuration with the earlier agx (`agx config export`), then move the file away; logins and stored secrets must be set again. MCP launch context renames `context.session` to `context.launch`, sent as `X-Agx-Launch`; `X-Agx-Harness` carries `claude-code` for Claude Code, and `X-Agx-Harness-Name` becomes `X-Agx-Harness-Definition`. The built-in `agx` server's `update_configuration` takes `add_package`, and `get_resource` returns a skill with snake_case keys. ([#99](https://github.com/tarik02-org/agx/pull/99))

### Minor changes

- agx hub: configuration and rules model v2 with named contexts, named toggleable prioritized rules, strict domination precedence (off > offer > on), resource labels vs context signals, standalone and MCP annotation-aware tool policies with presets, personal bundles, Solo mode UI, and unified Rules & Server screens. ([#107](https://github.com/tarik02-org/agx/pull/107))
- agx hub: interactive fullscreen Explain Flow diagram on the Rules preview tab with composable context switching, purpose-grouped expandable resource grids, smooth layout reflow, and per-resource causal traces. ([#109](https://github.com/tarik02-org/agx/pull/109))
- agx hub: run long-running and approval-gated tool calls durably in the background, with `hub_call_start`, `hub_call_status`, `hub_call_wait`, `hub_call_list`, and Standard Webhooks-signed HTTPS `hub_call_watch` callbacks. Removes `AGX_HUB_APPROVAL_WAIT` (no alias) and replaces it with `AGX_HUB_BACKGROUND_AFTER`, lowering the default inline wait from 5 minutes to 45 seconds. ([#106](https://github.com/tarik02-org/agx/pull/106))
- agx hub, the self-hosted server that gives every harness one MCP endpoint, now lives in the agx repository and is released with agx: every release, nightly and preview has the agx binaries and the hub's image, `ghcr.io/tarik02-org/agx-hub`, with one version for both. This release breaks the hub's schema, API, MCP tools and configuration: machines are clients, the hub's own tools are `hub_*` with snake_case arguments, one `AGX_HUB_SECRET` replaces the master key and auth secret, and API tokens start `agxh_`. A rule now turns targets on, offers them on request and turns them off in one batch, edited by kind in the web app, and tightens tools by name or by pattern (`delete_*`). A database of an earlier hub is not upgraded automatically. ([#99](https://github.com/tarik02-org/agx/pull/99))
- Shorten Claude Code skill plugin prefix from `agx-managed:<name>` to `agx:<name>`. ([#108](https://github.com/tarik02-org/agx/pull/108))

### Patch changes

- agx hub: while a sign-in to a server waits, Register again signs in with a new client registration, for a provider that forgot agx hub's and shows its own error page. ([#105](https://github.com/tarik02-org/agx/pull/105))
- agx hub: a whole row in the server, instruction, prompt, skill and bundle lists opens it, not just its name; select menus grow to fit their options; form field descriptions sit in an info tip beside the label. ([#111](https://github.com/tarik02-org/agx/pull/111))

## [0.2.3](https://github.com/tarik02-org/agx/compare/v0.2.2...v0.2.3) (2026-12-08)


### Bug Fixes

* name the method in the skills listener's subscriptions/listen request ([#95](https://github.com/tarik02-org/agx/issues/95)) ([5e54b63](https://github.com/tarik02-org/agx/commit/5e54b63f9c7708746c48b85bc733c115f3d25802))

## [0.2.2](https://github.com/tarik02-org/agx/compare/v0.2.1...v0.2.2) (2026-12-06)


### Miscellaneous Chores

* release 0.2.2 ([#92](https://github.com/tarik02-org/agx/issues/92)) ([6f4ce2e](https://github.com/tarik02-org/agx/commit/6f4ce2e06cc2762059b53aec68bbb5d87aaad54c))

## [0.2.1](https://github.com/tarik02-org/agx/compare/v0.2.0...v0.2.1) (2026-12-05)


### Bug Fixes

* keep oauth mcp servers connected when the credential store is busy ([#87](https://github.com/tarik02-org/agx/issues/87)) ([b8202d6](https://github.com/tarik02-org/agx/commit/b8202d6f502f06e45dd39e436394fade077a7a6e))
* keep state database reads from waiting on writers ([#88](https://github.com/tarik02-org/agx/issues/88)) ([fa700ae](https://github.com/tarik02-org/agx/commit/fa700ae1da2791d7a32de54c55c03414d37d4de8))
* load the agx plugin on opencode 2.4.4 ([#85](https://github.com/tarik02-org/agx/issues/85)) ([ebc3efe](https://github.com/tarik02-org/agx/commit/ebc3efe5a653c78520af8c2f0d699a9a99b96535))

## [0.2.0](https://github.com/tarik02-org/agx/compare/v0.1.0...v0.2.0) (2026-12-03)


### Features

* deliver HTTP MCP server instructions through native harness channels ([#83](https://github.com/tarik02-org/agx/issues/83)) ([eb71e4b](https://github.com/tarik02-org/agx/commit/eb71e4b4af32bdf0ff4cf68efec344f617f7bac3))

## 0.1.0 (2026-12-02)


### Miscellaneous Chores

* release 0.1.0 ([4318c11](https://github.com/tarik02-org/agx/commit/4318c11752dd3a7447e7e4f6d0a43e54e73546c7))

## [Before the first release](https://github.com/tarik02-org/agx/tree/7bb93962ebcbddb4f08fb6469d87c17cbfaa22df)

What agx was when releases began. 0.1.0 is this with the changes its entry lists:

- Directory-scoped configuration: scope rules that add and remove skills, instructions, MCP
  servers, and bundles per directory or harness, and `agx explain` with provenance.
- Two places to define things. Local configuration, saved by commands in the daemon's SQLite
  state (`agx mcp|skill|instructions|harness add|list|remove`, `agx use`, `agx unuse`,
  `agx config export`), and declarative YAML overlays: a root `agx.yaml` listing fragments and
  holding daemon settings. An overlay's definition replaces a local one of the same name.
- Skills and instructions from directories, Git, or inline text; packages from local paths
  and Git with lockfiles, pinned sources, and content-addressed installation.
- Skills MCP servers serve over the MCP Skills extension, for servers with `skills: true`:
  deployed as native skills to harnesses that cannot load them (`mcp_skills` on harness
  definitions), selectable per directory and harness as `<server>/<name>` or `<server>/*`,
  and fetched again as the server announces changes.
- Launches of Codex, Claude Code, and Pi with their skills, instructions, MCP servers, and
  harness settings; harness definitions based on a built-in, shims and links that put them
  on `PATH`, and a launcher and `agx sessions` that search and resume sessions.
- OpenCode 2 through a native plugin that gives its server directory-scoped resources and
  lists its sessions in the launcher.
- Two binaries: `agx`, the client, and `agxd`, a per-user daemon that owns the database, the
  secrets, and MCP servers over stdio and HTTP. It shares local server processes per
  directory, repository, or globally, and exposes them to each launch through expiring
  grants. Launches survive daemon restarts, upgrades, and crashes. A service manager can run
  the daemon instead (`daemon.managed`).
- On-demand MCP servers reached with `agx mcp call`, `agx mcp tools`, and generated
  TypeScript clients (`agx mcp types`).
- Launch context for HTTP MCP servers: `context` sends the launch directory, Git remote,
  launch ID, harness, and the directory's scope `tags` as request headers, each only when asked
  for.
- HTTP MCP servers are reached over the sessionless MCP 2026-07-28 revision as well as the
  initialize handshake.
- `codex app-server` hosts get resources per thread.
- Any agent that speaks the Agent Client Protocol (versions 1 and 2), through harness
  definitions on the `acp` base: each session gets its directory's MCP servers and
  instructions in the forms the agent advertises; agents without HTTP MCP servers reach
  them over stdio through `agx mcp bridge`. `settings.serve` names the arguments that
  start the ACP server, so an agent that is also a terminal CLI keeps working as one.
- Injected values (`!env`, `!file`, `!secret`) that never reach snapshots, output, or logs;
  secrets from commands, sops, an encrypted store keyed by the OS keychain, or OAuth with
  `agx secret login` and automatic refresh.
- A Connect API for everything the commands do, with Go and TypeScript clients.
- `agx doctor`, `--json` on every command, shell completions, `agx man`, JSON Schemas for
  the root file, fragments, and package manifests, a Home Manager module, and a nightly
  prerelease per `master` build.
