# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org);
before 1.0.0, a breaking change raises the minor version. Each release's entry is written by
release-please from the titles of the pull requests it contains; see
[Releasing](docs/development/releasing.md).

<!-- release-please adds each release above the first heading that starts with "[" or a digit. -->

## [0.2.4](https://github.com/tarik02-org/agx/compare/v0.2.3...v0.2.4) (2026-12-08)


### Bug Fixes

* release the state directory before removing the daemon's discovery ([#97](https://github.com/tarik02-org/agx/issues/97)) ([031632d](https://github.com/tarik02-org/agx/commit/031632daa4de69e35d7a1443c075ae82ff14aa7d))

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
