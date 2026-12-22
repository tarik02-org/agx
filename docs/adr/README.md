# Architecture decision records

Each record states one decision that is in force, why it was made, what follows from it, and
the alternatives rejected. [Design](../design.md) explains what agx is for and
[architecture](../architecture.md) how the code is organised; the records explain the choices
behind both. The code stays the source of truth for what agx does.

| ADR                                                         | Decision                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [0001](0001-configuration-root-fragments-and-scopes.md)     | A root file lists fragments; directory scopes add and remove resources, never select a set |
| [0002](0002-local-configuration-with-yaml-overlays.md)      | Command edits are local configuration in the daemon's database; YAML fragments overlay it  |
| [0003](0003-packages-locks-and-pinned-sources.md)           | Packages install explicitly into a content-addressed cache, locked unless pinned           |
| [0004](0004-injected-values-and-secrets.md)                 | `!secret`, `!env`, and `!file` inject values at launch; secrets inline or shared; sops     |
| [0005](0005-encrypted-secret-store.md)                      | Stored secrets are encrypted in `state.db` under one OS keychain key                       |
| [0006](0006-harness-definitions-modes-and-settings.md)      | Harness definitions extend built-ins, with mode-scoped arguments and native settings       |
| [0007](0007-harness-adapters-and-shims.md)                  | Harnesses integrate through adapters with optional capabilities; definitions become shims  |
| [0008](0008-client-and-daemon.md)                           | A Go client and daemon talk Connect; only the daemon links storage                         |
| [0009](0009-daemon-owned-mcp-endpoints-and-oauth.md)        | The daemon serves each launch's MCP servers on endpoints of its own and handles OAuth      |
| [0010](0010-launches-grants-leases-and-restarts.md)         | Launches are leased with separate credentials and survive daemon restarts                  |
| [0011](0011-launches-follow-configuration.md)               | Launches follow their directory's configuration; integrations take resource leases         |
| [0012](0012-state-directory-is-the-daemon.md)               | The state directory is the daemon's identity, and the daemon keeps its databases open      |
| [0013](0013-shared-mcp-server-processes.md)                 | Stdio MCP server processes are shared across launches only on request                      |
| [0014](0014-skills-and-instructions-from-mcp-servers.md)    | Skills and instructions MCP servers serve are delivered natively and followed              |
| [0015](0015-session-mcp-and-on-demand-calls.md)             | Every launch gets a built-in agx MCP server; servers can be called on demand               |
| [0016](0016-per-thread-launches-for-multi-session-hosts.md) | Multi-session hosts (Codex app-server, ACP agents) get a launch per thread                 |
| [0017](0017-launcher-and-session-search.md)                 | Bare `agx` opens a launcher that searches the harnesses' own session stores                |
| [0018](0018-system-prompt-edits.md)                         | System prompt edits append, prepend, replace or patch a captured default or a host's text  |

This set replaces the earlier records (numbered 0000 to 0037), which recorded each step of the
design as it happened. Git history keeps them.

## Writing a record

- **When.** Record a decision that is hard to reverse, would surprise a reader of the code, and
  came out of a real trade-off. Skip what is easy to undo or has no real alternative.
- **File.** `NNNN-short-slug.md`, numbered after the highest existing record. Numbers are not
  reused.
- **Shape.** A title stating the decision (`# NNNN. Do this`), a `Status:` line, then
  `## Context`, `## Decision`, `## Consequences`, and `## Alternatives rejected`. Aim for 40 to
  80 lines; leave out implementation detail the code already says.
- **Status.** `accepted` for a decision in force. There are no superseded records in this
  directory.
- **When a decision changes**, rewrite the record so it states the decision as it now stands,
  and list the approach it replaced under "Alternatives rejected" with why it was dropped. If a
  decision no longer holds at all, delete its record. Update links in the docs and code comments
  in the same change.
- **Add a row** to the table above.
