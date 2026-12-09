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
- [Releasing](releasing.md): changesets, releases, nightlies, previews, and pull request titles.
- [Design](../design.md): what agx is and why it is shaped this way.
- [Architecture](../architecture.md): binaries, packages and their dependency rules,
  processes, the daemon's lifecycle, data, and the main flows.
- [Architecture decision records](../adr/README.md) and the [glossary](../../GLOSSARY.md).

## Building and testing

`nix develop` provides Go, Buf, golangci-lint, gopls, GoReleaser, Node.js, and pnpm; otherwise install Go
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
Durable state and disposable cache have independent migration histories. Write
transactions begin immediate; read-only ones (`sql.TxOptions{ReadOnly: true}`)
begin deferred and do not wait for writers. Tests open databases unbound, through
`internal/storage/storagetest`. [Architecture](../architecture.md#data) describes
the databases and [ADR 0012](../adr/0012-state-directory-is-the-daemon.md) why they
are shaped this way.

Release builds set the same version on both binaries, reported by `agx --version`
and `agxd --version`. Commands compare it to decide whether they replace an older
daemon:
`-ldflags "-X github.com/tarik02-org/agx/internal/control.Version=1.2.3"`. Until
the first tag, the Nix package reports `0.0.0-dev.<commit time>+<commit>`, so a
later build replaces the daemon of an earlier one; neither is ordered against
the unknown `dev` version of a plain build. Version comparison uses semver, with
nightly commit counts in build metadata compared separately.

[Architecture](../architecture.md#packages) lists every package and the rules
between them. `cmd/agx/deps_test.go` fails when the client links the daemon,
`database/sql`, SQLite, Goose, or the storage packages.

Go messages and Connect handlers live in `gen/agx/v1`; TypeScript Protobuf
messages and service descriptors live in `packages/client/gen`. Regenerate them with
`buf generate`; TypeScript consumers need `@bufbuild/protobuf` and can build
Connect clients with `@connectrpc/connect`. Generator versions are pinned in
[buf.gen.yaml](../../buf.gen.yaml).

## The TypeScript workspace

The pnpm workspace under `packages/` holds agx's client and OpenCode plugin, agx hub
(`packages/hub-*`, see [its development notes](../hub/development.md)) and the release
tool. [AGENTS.md](../../AGENTS.md) lists the packages and their rules.

```sh
pnpm install
pnpm check      # the hub's types, format, lint, agx's types, and the hub's and release tool's tests
pnpm test       # the OpenCode plugin's tests, against a built agx (needs Go)
```

## Releasing

Pull requests add changesets (`pnpm changeset`); a version pull request turns them into the
next version and its changelog entry, and merging it publishes the release: agx's archives,
built by GoReleaser with shell completions and the man page, and the hub's image. Every
`master` commit that passes CI publishes a nightly prerelease, and a pull request labelled
`build-artifacts` a preview. The release tool in `packages/release` does each step.
[Releasing](releasing.md) has the details and the one-time setup. Workflow actions are pinned
to commits, which Dependabot proposes to move monthly.
