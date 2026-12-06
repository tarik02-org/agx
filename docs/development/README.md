# Developing agx

These notes are for people working on agx itself. For using agx, start at the
[documentation index](../README.md).

- [Building and testing](#building-and-testing)
- [Management API](api.md): the Connect services the CLI talks to, and the
  [Protobuf contract](../../api/agx/v1/agx.proto).
- [Verification](verification.md): how behavior is tested, what was checked by
  hand, and known limits.
- [Library choices](libraries.md).
- [OpenCode plugin](opencode.md): development, distribution and advanced options.
- [Releasing](releasing.md): releases, nightlies, previews, and pull request titles.
- [Architecture decision records](../adr/) and the [glossary](../../GLOSSARY.md).

## Building and testing

`nix develop` provides Go, Buf, golangci-lint, and gopls; otherwise install Go
1.26 and golangci-lint 2.12.

```sh
go build ./cmd/...                        # client and daemon
go test ./...                              # unit tests
go test -tags e2e ./internal/e2e/...       # builds agx/agxd pairs and runs them end to end
golangci-lint fmt ./... && golangci-lint run ./...
GOOS=windows golangci-lint run ./...
buf lint && buf generate && go generate ./...   # Protobuf bindings, JSON Schemas, and SQL queries
nix build .#agx
nix flake check                            # includes Home Manager overlay validation
```

Tests isolate `HOME`, the `AGX_*` paths, and the harness stores, and need no
network. CI also checks that generated code is current.

SQLite queries live under `internal/storage/{state,cache}`. Embedded Goose
migrations are the schema source for sqlc; `go generate ./internal/storage` uses
the pinned generator. Generated query code is checked in. Add forward migrations
with the next version and update `PRAGMA user_version` in the same migration.
Durable state and disposable cache have independent migration histories.
`agxd` opens both databases once at startup and passes the handles to the stores
([ADR 0036](../adr/0036-daemon-keeps-databases-open.md)). Transactions begin
immediate; read-only ones (`sql.TxOptions{ReadOnly: true}`) begin deferred and do
not wait for writers. `storage.Open` binds the state database to the daemon's root
configuration, between migrations 7 and 8, which keep only that configuration's rows of
databases daemons used to share. An unbound database with rows of several roots binds only to
the default root, one with rows of one root only to that root; tests open it unbound.

Release builds set the same version on both binaries, reported by `agx --version`
and `agxd --version`. Commands compare it to decide whether they replace an older
daemon:
`-ldflags "-X github.com/tarik02-org/agx/internal/control.Version=1.2.3"`. Until
the first tag, the Nix package reports `0.0.0-dev.<commit time>+<commit>`, so a
later build replaces the daemon of an earlier one; neither is ordered against
the unknown `dev` version of a plain build. Version comparison uses semver, with
nightly commit counts in build metadata compared separately. Each state directory
gets one daemon, in a runtime directory named after its canonical path, and is
bound to one root configuration ([ADR 0037](../adr/0037-state-directory-is-the-daemon.md));
protocol numbers and executable-content fingerprints are unnecessary before the first release.

`cmd/agx` links the CLI and RPC client; it must not link the daemon, database/sql,
SQLite or Goose. Its dependency test enforces that boundary. `cmd/agxd` owns
serving and signal handling. In the client, `internal/cli` holds the command
tree, `internal/cli/daemonclient` finds, starts and calls the daemon, and
`internal/cli/wrapper` launches harnesses and keeps their launches attached to
the daemon. Pure configuration, authentication and session models live
separately from `configstore`, `secretstore` and `sessionstore`, which own
persistence. Configuration editing and package installation take local data
explicitly and return changes for the daemon to persist. This prepares reuse by a
future daemonless runtime; no daemonless launch mode is implemented yet.

`internal/daemon` holds the RPC server: launches and their leases, the agx MCP
server of each launch, configuration, package and secret RPCs, and shutdown.
What has its own state behind a small type lives in its subpackages, which do not
import the server:

- `daemonstate`: what a daemon saves for the next one: its port, revoked
  launches, and MCP servers attached to single launches, sealed under their grants.
- `mcpclient`: the daemon's own pooled MCP client sessions to endpoints, over
  in-memory connections, and how failed exchanges with servers are reported.
- `mcpserved`: skills and instructions MCP servers serve agx, fetched into the
  cache and followed while running launches use the servers.
- `icons`: icons of skills and MCP servers, as data URIs for the web UI.

Go messages and Connect handlers live in `gen/agx/v1`; TypeScript Protobuf
messages and service descriptors live in `packages/client/gen`. Regenerate them with
`buf generate`; TypeScript consumers need `@bufbuild/protobuf` and can build
Connect clients with `@connectrpc/connect`. Generator versions are pinned in
[buf.gen.yaml](../../buf.gen.yaml).

## Releasing

release-please keeps a release pull request open; merging it tags and publishes the
release, whose archives GoReleaser (`.goreleaser.yaml`) builds with shell completions
and the man page. Every `master` commit that passes CI publishes a nightly
prerelease, and a pull request labelled `build-artifacts` a preview. Pull request
titles follow Conventional Commits. [Releasing](releasing.md) has the details and
the one-time setup. Workflow actions are pinned to commits, which Dependabot
proposes to move monthly.
