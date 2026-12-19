# Architecture

This page describes how agx's code is organised today: the binaries, the packages and the rules
between them, the processes at runtime, the daemon's lifecycle, the data it keeps, and the main
flows. [Design](design.md) explains what agx is for; the [decision records](adr/README.md)
explain individual choices. Developer workflow is in [Developing agx](development/README.md), the
RPC contract in [Management API](development/api.md).

## Binaries

| Binary | Package    | Role                                                                                       |
| ------ | ---------- | ------------------------------------------------------------------------------------------ |
| `agx`  | `cmd/agx`  | The client: command tree, launcher, wrapper that runs harnesses, shims, the RPC client.    |
| `agxd` | `cmd/agxd` | The daemon: configuration, launches, MCP endpoints, credentials, storage, the Connect API. |

Both are thin `main` packages: `cmd/agx` calls `internal/cli`, `cmd/agxd` calls
`internal/daemoncmd`. They are built and released together with one version
(`internal/control.Version`). The client finds `agxd` beside the real `agx` executable (following
symlinks and Windows shim targets) or at `AGX_DAEMON` ([ADR 0008](adr/0008-client-and-daemon.md)).

## Packages

### Client

| Package                     | Responsibility                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `internal/cli`              | The cobra command tree, output and JSON documents, editing commands, `agx mcp`, `doctor`, completion.           |
| `internal/cli/daemonclient` | Find the daemon of a state directory from discovery, start, stop, replace, and call it.                         |
| `internal/cli/wrapper`      | Run a harness: prepare its launch, spawn it, renew the lease, attach it to a new daemon, relay threads, finish. |
| `internal/cli/launcher`     | The full-screen picker bare `agx` opens: harnesses and sessions in one search.                                  |
| `internal/cli/prompt`       | Interactive prompts (huh forms on stderr).                                                                      |
| `internal/cli/ui`           | Human output: styles, diagnostics, progress, colour decisions per stream.                                       |
| `internal/mcpbridge`        | `agx mcp bridge`: serve one launch endpoint over stdio for agents without HTTP MCP.                             |
| `internal/shims`            | Create and remove the shim executables of harness definitions.                                                  |

### Daemon

| Package                       | Responsibility                                                                                                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `internal/daemoncmd`          | `agxd`'s entry point: flags, paths, signals, the restart exit code.                                                                                                                                                   |
| `internal/daemon`             | The server: startup and shutdown, Connect services, launches and leases, reconciliation, thread launches, resource leases, the MCP request router, the built-in `agx` server, configuration edits, packages, secrets. |
| `internal/daemon/daemonstate` | What a daemon saves for the next one: its port, revoked launches, temporary attachments sealed under grants.                                                                                                          |
| `internal/daemon/mcpclient`   | The daemon's own pooled MCP client sessions to its endpoints, for tool calls, search, and fetches.                                                                                                                    |
| `internal/daemon/mcpserved`   | Skills and instructions MCP servers serve: fetching into the cache and following changes.                                                                                                                             |
| `internal/daemon/icons`       | Icons of skills and MCP servers, remembered for the web UI.                                                                                                                                                           |

### Storage (daemon only)

| Package                               | Responsibility                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `internal/storage`                    | Open `state.db` and `cache.db`: permissions, migrations, binding, WAL, pool.                 |
| `internal/storage/statedb`, `cachedb` | sqlc-generated queries; the SQL lives in `internal/storage/state` and `cache`.               |
| `internal/configstore`                | Local configuration: load it into the configuration model, write revisioned edits and locks. |
| `internal/secretstore`                | The encrypted secret store and the keychain master key.                                      |
| `internal/sessionstore`               | The session-file cache and launch records; matching sessions to launches.                    |
| `internal/sessionprovider`            | Sessions published by native integrations (the OpenCode plugin).                             |

### Configuration and packages

| Package                  | Responsibility                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `internal/config`        | The configuration model: decoding YAML and local data, validation, merging, scope resolution, snapshots, injected values, settings, change detection (`Inputs`). |
| `internal/configedit`    | Semantic edits of local configuration, staged and validated before the daemon commits them.                                                                      |
| `internal/packages`      | Install, update, and inspect Git packages into the content-addressed cache.                                                                                      |
| `internal/resources`     | Portable content (skill trees with digests, instruction text) for resource leases.                                                                               |
| `internal/sysprompt`     | System prompt edits: ordering, applying patches, planning base edits through a harness's own mechanisms.                                                         |
| `internal/promptcapture` | Capture harness default system prompts (Claude Code through a stub API, Codex from its model catalog) and cache them.                                            |
| `internal/launchcontext` | The launch context HTTP MCP servers can ask for, and its headers.                                                                                                |

### MCP

| Package                    | Responsibility                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `internal/mcpruntime`      | MCP endpoints: the HTTP proxy, stdio processes, session limits, shared servers and their multiplexer, instruction stripping. |
| `internal/auth`            | Secret resolution (`command`, `keychain`, `oauth`, `sops`), OAuth login, refresh, and the callback.                          |
| `internal/mcpskills`       | Fetch skills over the MCP Skills extension, check them, keep them in the cache, listen for changes.                          |
| `internal/mcpinstructions` | Fetch and cache the instructions of servers whose instructions agx delivers.                                                 |
| `internal/mcpsysprompts`   | Fetch and cache the system prompt edits servers with `system_prompts: true` serve; push them captured defaults.              |
| `internal/mcptools`        | Describe tools: signatures, TypeScript declarations, argument coercion, the generated client.                                |

### Harnesses

| Package                             | Responsibility                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| `internal/adapters`                 | The adapter capabilities, the registry, the launch plan, artifacts, shared helpers.                 |
| `internal/adapters/builtin`         | The explicit list of built-in adapters.                                                             |
| `internal/adapters/codex`           | Codex: `-c` overrides, the local plugin marketplace, sessions, settings.                            |
| `internal/adapters/codex/appserver` | The Codex app-server relay rules (thread launches).                                                 |
| `internal/adapters/claude`          | Claude Code: per-launch plugin directory, `--mcp-config`, `--settings`, the SDK `initialize` merge. |
| `internal/adapters/pi`              | Pi: `--skill` paths, the appended system prompt, a generated MCP extension.                         |
| `internal/adapters/opencode`        | OpenCode: starts the client; its plugin takes resources.                                            |
| `internal/adapters/acp`             | Any ACP agent: the relay rules, capability tables, the stdio bridge entries.                        |
| `internal/adapters/relay`           | Newline-delimited JSON-RPC relay shared by app-server and ACP.                                      |
| `internal/sessions`                 | List the harnesses' own sessions with bounded parsing.                                              |

### Shared foundations

| Package                    | Responsibility                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `internal/control`         | What client and daemon agree on: version, discovery file, reserved command names, headers, timeouts.                                  |
| `internal/platform`        | Paths (`AGX_CONFIG`, `AGX_CACHE`, `AGX_STATE`, the runtime directory), canonical paths, process groups and Job Objects, stop signals. |
| `internal/securefs`        | Private files and directories, atomic writes, tokens.                                                                                 |
| `gen/agx/v1`               | Generated Protobuf messages and Connect handlers for `api/agx/v1/agx.proto`.                                                          |
| `internal/tools/schemagen` | Generates the JSON Schemas in `schema/`.                                                                                              |
| `internal/e2e`             | End-to-end tests against built binaries, a fake harness, and a fake MCP server.                                                       |

### TypeScript

| Package             | Responsibility                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `packages/client`   | Generated TypeScript messages and service descriptors, plus a small client: discovery, connection, session publishing.       |
| `packages/opencode` | The OpenCode 2 plugin: a resource lease per directory, skills and instructions into OpenCode, MCP tools, session publishing. |

## Dependency rules

```mermaid
flowchart TB
    subgraph bin["binaries"]
        agx["cmd/agx"]
        agxd["cmd/agxd + daemoncmd"]
    end
    subgraph client["client"]
        cli["cli, launcher, prompt, ui"]
        dc["cli/daemonclient"]
        wrapper["cli/wrapper"]
        bridge["mcpbridge"]
    end
    subgraph server["daemon"]
        daemon["daemon"]
        dsub["daemonstate, mcpclient,<br/>mcpserved, icons"]
    end
    subgraph store["storage (daemon only)"]
        stores["configstore, secretstore,<br/>sessionstore, sessionprovider"]
        sqlite["storage, statedb, cachedb"]
    end
    subgraph mcp["MCP"]
        runtime["mcpruntime"]
        authp["auth"]
        served["mcpskills, mcpinstructions"]
        tools["mcptools"]
    end
    subgraph harness["harnesses"]
        adapters["adapters + builtin"]
        impls["codex, claude, pi,<br/>opencode, acp, relay"]
        sess["sessions, shims"]
    end
    subgraph core["configuration"]
        config["config"]
        edit["configedit, packages"]
        res["resources, launchcontext"]
    end
    subgraph base["foundations"]
        found["control, platform, securefs"]
        gen["gen/agx/v1"]
    end

    agx --> cli
    agxd --> daemon
    cli --> dc
    cli --> wrapper
    cli --> bridge
    cli --> served
    cli --> tools
    cli --> edit
    wrapper --> dc
    dc --> gen
    daemon --> dsub
    daemon --> stores
    daemon --> runtime
    daemon --> served
    daemon --> edit
    dsub --> runtime
    dsub --> sqlite
    stores --> sqlite
    stores --> config
    served --> runtime
    runtime --> authp
    authp --> config
    impls --> adapters
    adapters --> config
    sess --> adapters
    cli --> adapters
    daemon --> adapters
    edit --> config
    config --> res
    config --> found
    daemon --> gen
```

The arrows show the main imports between groups; every group may also use the foundations.
The rules:

- **The client never links the daemon or storage.** `cmd/agx` must not depend on
  `internal/daemon`, `internal/storage`, `configstore`, `secretstore`, `sessionstore`,
  `database/sql`, SQLite, or Goose; `cmd/agx/deps_test.go` checks it. The client reaches the
  daemon only through `gen/agx/v1` and `daemonclient`. It reads the skill and instruction caches
  of `mcpskills` and `mcpinstructions` (files, not databases) for `explain` and `doctor`.
- **Only `internal/daemon` assembles storage.** Stores take an open `*sql.DB`; they never open
  one themselves.
- **Daemon subpackages do not import `internal/daemon`.** They hold state behind small types the
  server uses.
- **Configuration does not know adapters.** `internal/config` imports no adapter; it receives a
  `config.Builtins` value (built-in names, modes, settings rules, reserved command names) that
  `adapters/builtin` builds. Adapters import `config`.
- **Adapters do not know the daemon or the CLI.** They turn a snapshot into native arguments and
  files; the wrapper spawns, the daemon prepares.
- **Persistence stays out of models.** `config`, `auth`, and `sessions` hold models and logic;
  `configstore`, `secretstore`, and `sessionstore` persist them.
- **No registration through `init`.** Lists of adapters and services are explicit.

## Processes

```mermaid
flowchart LR
    subgraph user["user's session"]
        shell["shell or tool"]
        agxcli["agx CLI"]
        wrap["agx wrapper<br/>(agx codex, a shim)"]
        harn["harness process"]
        brg["agx mcp bridge<br/>(ACP agents without HTTP)"]
        oc["OpenCode server<br/>+ agx plugin"]
    end
    subgraph d["agxd (one per state directory)"]
        listener["loopback listener 127.0.0.1"]
        connectapi["Connect services"]
        ep["/launch/id/mcp/server"]
        builtin["/launch/id/mcp/agx"]
        cb["/oauth/callback"]
        stdio["stdio MCP processes<br/>(per session or shared)"]
    end
    remote["remote MCP servers"]
    browser["browser"]

    shell --> agxcli
    shell --> wrap
    agxcli -- "management token" --> connectapi
    wrap -- "management + lifecycle token" --> connectapi
    wrap -- "spawns, supervises" --> harn
    harn -- "grant" --> ep
    harn -- "grant" --> builtin
    harn -- "spawns" --> brg
    brg -- "grant" --> ep
    oc -- "management + lifecycle token" --> connectapi
    oc -- "grant" --> ep
    listener --- connectapi
    listener --- ep
    listener --- builtin
    listener --- cb
    ep --> stdio
    ep --> remote
    browser --> cb
    agxcli -. "starts if needed" .-> d
```

- **Client.** Each `agx` command is a short process. Commands that need the daemon find it
  through the discovery file and start `agxd` detached if none answers (unless
  `daemon.autostart: false`, `AGX_NO_AUTOSTART=1`, or `daemon.managed`).
- **Wrapper.** `agx <harness>` and shims stay running as the harness's parent: they spawn it,
  forward its exit status, renew its lease, and, for thread-serving processes, relay its
  protocol. The harness gets `AGX_MCP_GRANT`, `AGX_LAUNCH_ID`, and `AGX_WRAPPER_PID`; management
  and lifecycle tokens are removed from its environment.
- **Daemon.** One `agxd` per state directory, on one loopback port, serving the Connect services,
  the MCP endpoints, the built-in `agx` server, and the OAuth callback. Requests with another
  `Host` or `Origin` are refused. It runs every stdio MCP server process, in its own process group
  (a Job Object on Windows).
- **Per-launch endpoints.** `/launch/<id>/mcp/<server>` per selected server and
  `/launch/<id>/mcp/agx`, authorized by the launch grant. A thread-serving process has no
  endpoints of its own; each thread launch has its own.

## Daemon lifecycle

**Startup** (`daemon.Serve`):

1. Take the **startup lock** `daemon.lock` in the runtime directory
   `<cache>/runtime/<hash of the state path>/`, retrying for two seconds while another daemon
   starts. Leftover discovery means the previous daemon was killed; remember its port and remove
   the file.
2. Take the **state lock** `<state>/daemon.lock`, so no second daemon uses the state directory
   through another cache.
3. **Open the databases once**: `state.db` (migrated, bound to the root configuration on first
   open; another root, or a schema before the baseline, is refused) and `cache.db`. A failure to
   open either stops startup.
4. **Load configuration** (local configuration plus YAML overlays). An invalid configuration does
   not stop the daemon; it serves with defaults and reports the error.
5. **Load saved state** (port, revocations) and bind the previous port when free, else any port.
6. Write the private **discovery** file (`daemon.json`: URL, management token, version, PID,
   configuration) before serving, then serve.

**Running.** Every second the daemon expires lapsed leases and idle pooled client sessions, and
reconciles launches with their directory's configuration. One lease after startup it removes
launch files no attached launch claimed and cleans the cache; cache cleaning then repeats hourly.

**Draining and stopping.** A stop request (`agx daemon stop`, a newer client replacing it, or
SIGTERM/SIGINT) starts draining: procedures that start work and new MCP sessions are refused with
`Agx-Daemon-Stopping`, requests in flight get the grace period (10 seconds, `--timeout`), then
the daemon ends its launches' sessions, lets stdio servers exit, waits for OAuth refreshes and
stores them, waits for package installations, closes the databases, and removes discovery last.
A second signal skips the rest. `--force` revokes every launch first. Under an external service
manager, a restart request exits with status 75.

**Launches survive restarts.** Launches are not saved by the daemon. Each wrapper (or
integration) keeps its launch and attaches it to the next daemon with `AttachLaunch`; until then
its endpoints answer 503 ([ADR 0010](adr/0010-launches-grants-leases-and-restarts.md)).

**Upgrades.** A client newer than the running daemon stops it gracefully and starts its own;
running launches attach to the new daemon. Only a newer client replaces a daemon.

## Data

| Where                                      | What                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `<state>/state.db`                         | Durable state ([ADR 0012](adr/0012-state-directory-is-the-daemon.md)), described below.    |
| `<state>/daemon.lock`                      | Held by the state directory's daemon.                                                      |
| OS keychain `agx/master-key`               | The key of the secret store ([ADR 0005](adr/0005-encrypted-secret-store.md)).              |
| `<cache>/cache.db`                         | Rebuildable: session-file metadata, published provider sessions, icons.                    |
| `<cache>/packages/<hash>`                  | Installed package content, content-addressed; `packages/pins/` records pinned sources.     |
| `<cache>/artifacts/`                       | Generated per-harness artifacts (plugins), keyed by content and adapter version.           |
| `<cache>/launches/<id>/`                   | One launch's own files (Claude settings file, Pi extension), removed when the launch ends. |
| `<cache>/native/`                          | Codex's local plugin marketplace.                                                          |
| `<cache>/mcp-skills/`, `mcp-instructions/` | Skills and instructions fetched from MCP servers.                                          |
| `<cache>/runtime/<hash>/`                  | Runtime files: `daemon.json` (discovery), `daemon.lock` (startup lock), `daemon.log`.      |
| `agx.lock.json`                            | Lockfile beside each YAML fragment that declares unpinned packages.                        |

`state.db` tables, in broad strokes:

- `secrets`: sealed credentials and keychain values.
- `local_configuration`, `local_*`: local configuration, its revision, and local package locks.
- `root_configuration`: the root the database is bound to.
- `launches`, `launch_sessions`: launch records and the sessions matched to them.
- `daemon_state`, `revocations`: the daemon's port and launches revoked in the last week.
- `launch_attachments`: temporary MCP attachments, sealed under the launch grant's hash.

`cache.db` holds `session_files`, `provider_sessions`, and `icons`. Migrations are embedded Goose
SQL in `internal/storage/state` and `internal/storage/cache`; sqlc generates the queries. The
state schema starts at the baseline `001_state.sql`, the squashed history of agx 0.2; a database
of that history (recognised by its `configurations` table) is refused with a
`storage.LegacyError` naming the file to move away.

State is `$XDG_STATE_HOME/agx` or `AGX_STATE`; a non-default cache keeps it in `<cache>/state`.
Runtime files are in the cache, so clients find the daemon without opening the state directory.

## Configuration loading and following

1. `config` reads the root file (only `fragments` and `daemon`); a missing root means
   `fragments: [agx.d/*.yaml]`.
2. `configstore` loads local configuration from `state.db` into the same model.
3. Fragments load in order as overlays, with their lockfiles and installed packages; a YAML
   definition replaces a local one of the same ID
   ([ADR 0002](adr/0002-local-configuration-with-yaml-overlays.md)).
4. Validation runs on the merged result; an invalid result leaves the daemon on the last valid
   configuration and reports the error.
5. Resolution for a directory and harness applies scopes and harness rules
   ([ADR 0001](adr/0001-configuration-root-fragments-and-scopes.md)) and produces a snapshot.

The loader records its inputs (`config.Inputs`): the files and glob results it read, lockfiles,
pin records, package directories, and the local configuration revision. The daemon reloads only
when an input changed, checked whenever configuration is needed and by the reconciler every
second. Edits committed through the daemon wake the reconciler at once. Skill and instruction
file contents are not inputs; they change the snapshot ID through content hashes. Running
launches then follow as [ADR 0011](adr/0011-launches-follow-configuration.md) describes.

## Launching a harness

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant W as agx wrapper
    participant D as agxd
    participant H as harness
    participant M as MCP endpoint
    User->>W: agx codex (or a shim)
    W->>W: find the native executable on PATH
    W->>W: find agxd via discovery, start it if needed
    W->>D: Resolve(directory, harness)
    D-->>W: snapshot ID, environment names it reads
    W->>D: PrepareLaunch(snapshot ID, args, executable, inputs)
    D->>D: check snapshot, resolve injected values,<br/>build artifacts and endpoints, mint grant and lifecycle token
    D-->>W: spawn plan, grant, lifecycle token, renewal interval
    W->>D: RecordLaunch(start)
    W->>H: spawn with native args and AGX_MCP_GRANT
    W->>D: RenewLaunch(harness PID)
    H->>M: MCP over HTTP with the grant
    loop every renewal interval
        W->>D: RenewLaunch
        alt daemon does not hold the launch
            W->>D: AttachLaunch(launch, grant, token, inputs)
        end
    end
    H-->>W: exit status
    W->>D: FinishLaunch(exit code)
    W->>D: RecordLaunch(finish)
    W-->>User: same exit status
```

Passthrough invocations (`codex login`, `--help`) skip the launch: the wrapper asks
`ResolvePassthrough` for the definition's configured arguments and environment and runs the
harness directly. A thread-serving process (`codex app-server`, an ACP agent) gets a launch
without resources, and the wrapper prepares a thread launch per thread as it relays
([ADR 0016](adr/0016-per-thread-launches-for-multi-session-hosts.md)). The OpenCode plugin uses
`PrepareResources` and `WatchResources` instead of a wrapper.

## An MCP request through the daemon

```mermaid
sequenceDiagram
    autonumber
    participant H as harness
    participant R as daemon router
    participant E as endpoint (mcpruntime)
    participant A as auth.Manager
    participant S as secret store
    participant AS as authorization server
    participant U as upstream MCP server
    H->>R: POST /launch/id/mcp/github (Bearer grant)
    R->>R: launch known? grant matches? server selected?
    alt unknown launch
        R-->>H: 503 Retry-After
    else revoked or wrong grant
        R-->>H: 401
    else server not selected
        R-->>H: 403
    end
    R->>E: forward request
    E->>A: credential for the server's secret
    A->>S: read sealed credential
    S-->>A: OAuth token (expired)
    A->>A: lock this credential
    A->>AS: refresh_token grant
    AS-->>A: new access and refresh token
    A->>S: store sealed credential
    A-->>E: access token
    E->>U: request with Authorization, launch context headers
    U-->>E: response or event stream
    E-->>H: response, upstream auth headers removed
    opt upstream answers 401 with resource metadata
        E-->>H: server needs a login: run agx secret login github
    end
```

For a stdio server the endpoint instead resolves the server's environment when the session
starts, spawns the process (or joins a shared one), and relays messages between the streamable
HTTP transport and the process's stdio. Tool calls from `agx mcp call` and the built-in `agx`
server take the same path through the daemon's pooled client sessions (`mcpclient`).
