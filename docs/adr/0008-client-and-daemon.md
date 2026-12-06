# 0008. A Go client and daemon that talk Connect, with storage only in the daemon

Status: accepted.

## Context

agx is a networking and subprocess workload: it proxies MCP over HTTP, runs stdio servers,
supervises harness processes, and must ship as native executables for macOS, Linux, and
Windows. Many invocations are short (`agx --help`, completion, a launch), while the MCP runtime
and credentials need a long-lived owner. The CLI and a future UI need the same management
operations.

## Decision

**Go.** agx is written in Go. The MCP runtime uses the official MCP Go SDK over `net/http`.
Releases build without cgo.

**Two binaries.**

- `agx` (`cmd/agx`) is the client: the command tree, the launcher, the wrapper that runs
  harnesses, shims, and the RPC client. It must not link the daemon, `database/sql`, SQLite,
  Goose, or the storage packages (`storage`, `configstore`, `secretstore`, `sessionstore`).
  `cmd/agx/deps_test.go` enforces this.
- `agxd` (`cmd/agxd`) is the daemon: serving, storage, signal handling. The client finds it
  beside the real `agx` executable, or at `AGX_DAEMON`, never on `PATH`.

Both report one version; a client replaces a daemon only when it is newer (semver, with
nightly commit counts compared separately).

**Connect for management, native MCP for MCP.** Management (configuration, packages, launches,
resources, sessions, secrets, runtime views, tool calls) is a Protobuf API served with
Connect, generated for Go and TypeScript with Buf. It runs on the daemon's loopback listener
and requires the management token from the private discovery file, except for the few
procedures that check a launch's own credentials. MCP traffic stays on native MCP endpoints on
the same listener; it is not tunnelled through RPCs.

**Pure models apart from persistence.** Configuration loading, authentication, and session
models are packages of their own; the stores that persist them are separate. Commands stage
edits and installations locally, and the daemon validates and commits them. This keeps a
future runtime without a daemon or a database possible.

**Typed YAML.** YAML decodes into typed documents and composition is explicit code; generic
merging (Viper and similar) cannot express removal or provenance.

## Consequences

- `agx --help`, `--version`, schema output, completion scripts, and
  `agx config validate --yaml-only` work without a daemon. Shell completion asks a running daemon
  briefly and never starts one.
- Every command that reads managed configuration, launches a harness, or touches secrets starts
  the daemon if needed.
- The TypeScript client (`packages/client`) and the OpenCode plugin use the same contract.
- Install and upgrade the two binaries together.

## Alternatives rejected

- **Rust:** more complexity for no benefit in this workload.
- **One binary with a daemon subcommand:** the client would link SQLite and the whole runtime,
  and short commands would pay for it.
- **Direct database access from the CLI as a fallback:** two writers with different validation,
  and migrations run by whichever binary comes first.
- **MCP tunnelled through RPC, or a client-facing credential RPC:** harnesses speak native MCP,
  and credentials must not leave the daemon.
