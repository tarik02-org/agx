# Design

This page says what agx is and why it is shaped the way it is. [Architecture](architecture.md)
describes how the code is organised, and the [decision records](adr/README.md) give the reasons
for individual choices. The [glossary](../GLOSSARY.md) defines the terms used here.

## The problem

A developer who uses several coding agents (Codex, Claude Code, Pi, OpenCode, any ACP agent)
configures each of them separately. Every harness has its own place for skills, its own MCP
server list, its own instruction file, and its own way to log in to a server. The same GitHub
MCP server is configured four times, with four copies of a token. Work repositories want work
tools and personal ones do not, but harnesses configure either globally or per repository, and
the per-repository files belong to the repository, not to the developer.

Running MCP servers locally adds another layer. Each harness starts its own copy of every stdio
server, OAuth logins are repeated per harness, and a long-running agent that needs a server it
was not started with has no way to get one.

## What agx is

agx composes reusable agent resources for the directory a harness runs in, and launches the
harness with them in the harness's own native form. One configuration says which skills,
instructions, and MCP servers apply where; `agx codex`, `agx claude`, or a shim named after a
harness definition starts the harness with exactly those resources. A per-user daemon runs the
MCP servers, holds their credentials, and gives every launch its own authorised endpoints.

## Goals

- **One configuration for every harness.** Resources are defined once and delivered to each
  harness natively: skills as the harness's skills or plugins, instructions as its system
  prompt, MCP servers in its own MCP configuration.
- **Scoped by directory.** What a harness gets depends on the directory it runs in, through
  additive rules that inherit down the directory tree.
- **Explainable.** `agx explain` shows every resource a directory gets or loses, and the file
  and line, or local rule, that decided it.
- **Credentials stay in one place.** Secrets and OAuth tokens live in the daemon and its
  encrypted store. Harnesses get a launch grant, never a credential.
- **Native behaviour preserved.** agx keeps the harness's arguments, standard streams, exit
  status, account state, and session history. Launching never writes repository files, and
  selects resources per launch instead of toggling them in the user's native configuration.
- **Long-running agents keep working.** Launches survive daemon restarts and upgrades, and
  their MCP servers follow configuration changes while they run.
- **Portable configuration.** A configuration directory can be a Git repository, secrets
  included (sops), restored on another machine without extra tooling.
- **macOS, Linux, and Windows.**

## Non-goals

- **No harness home of its own.** agx does not replace `~/.codex` or `~/.claude`, hide the
  user's global skills, or own a harness's login.
- **No per-project configuration files.** agx never looks for configuration inside a project.
  A directory gets resources from rules in the user's configuration that name it.
- **No environments or profiles.** Directories inherit and adjust; there is no named
  environment to switch between.
- **No templating.** Values come from three tags (`!env`, `!file`, `!secret`), not from a
  template language.
- **No multi-user service.** The daemon serves one user on loopback. Any process of that user
  can reach it; agx does not sandbox one agent from another.
- **No tool catalog facade.** Harnesses see each MCP server's own tools, not a merged
  `search`/`call` catalog. The built-in `agx` server's search is an addition, for servers a
  launch did not start with.
- **No harness version management.**

## Principles

- **Compose, don't select.** Scope rules add and remove; they never pick a replacement set.
  Every inclusion and removal keeps its source, so the result can be explained.
- **Native output.** Each harness gets resources the way it loads its own. Where a harness
  cannot load something (skills over MCP, a system prompt over ACP), agx converts it.
- **Central ownership of MCP.** The daemon owns upstream sessions, processes, credentials,
  and refresh. Harnesses speak plain HTTP MCP to it.
- **Authority is separate and minimal.** Management, launch lifecycle, and MCP access are
  three different credentials; the harness only holds the last, scoped to its launch.
- **Launches never fetch.** Packages are installed explicitly and locked. Launching reads
  installed content and the cache; it does not reach the network for packages.
- **The code owns the details.** Configuration is typed and validated; composition is
  explicit code rather than generic merging.

## Core concepts

### Root configuration and fragments

The **root configuration** (`agx.yaml`, or `AGX_CONFIG`) lists **fragments** and holds daemon
settings, nothing else. A missing root reads as `fragments: [agx.d/*.yaml]`. Fragments hold
definitions and rules, so personal, work, and machine-local configuration (or a file Home
Manager generates) can live in separate files. Fragments are declarative **overlays** on top of
local configuration.

### Scopes

A **scope** rule adds resources to, or removes them from, a directory and everything below it;
a rule without a directory applies everywhere. Rules apply from shallow to deep, so deeper rules
win. A rule may be limited to some harnesses, and may give its directory tags that MCP servers
can ask for. Bundles expand before removals, so a deeper rule can drop one item from an
inherited bundle.

### Resources

- **Skills**: a `SKILL.md` with its scripts, references, and assets, from a path, a Git source,
  a package, configuration text, or an MCP server.
- **Instructions**: guidance applied to every launch without being invoked, from text, a file,
  or an MCP server's own instructions. They concatenate in resolution order.
- **MCP servers**: HTTP or stdio servers with the account used to reach them. A server is
  `native` (in the harness's tool list) or `on_demand` (reached through agx when needed).
- **Secrets**: how a credential is obtained: `command`, `keychain`, `oauth`, or `sops`, either
  top-level or inline in an MCP server's `auth`.
- **Harness definitions**: a built-in harness extended with an executable, arguments per
  mode, environment, native settings, and its own resource selection.

### Packages

A **package** is a versioned distribution unit of skills, instructions, MCP servers, and
bundles, usually a Git repository. A **bundle** selects resources from packages. Lockfiles pin
what was installed; installed content lives in a content-addressed cache. Sources pinned by a
full commit, a content hash, or a `/nix/store` path need no lock.

### Local configuration

Commands (`agx mcp add`, `agx skill add`, `agx use`) and the built-in `agx` server change
**local configuration**, which the daemon keeps in its state database. YAML fragments take
precedence over it: a same-name YAML definition replaces a local one. agx never edits YAML.

### Launches

A **launch** is a leased use of a directory's configuration. A process launch belongs to a
harness process the agx wrapper started; a **resource lease** is held by an integration such as
the OpenCode plugin, which takes the resources without agx starting a process. A process serving
many conversations (Codex app-server, an ACP agent) gets a **thread launch** per conversation.
Each launch has a **launch grant** for its MCP endpoints and a separate **lifecycle credential**
for renewing and finishing it.

### Sessions

A **session** is a conversation a harness keeps in its own store. agx reads those stores to
list and resume sessions from the launcher or `agx sessions`, and remembers which harness
definition started each one, so it resumes with the same definition.

### The daemon and its state directory

`agxd` is a per-user daemon on a loopback port. It loads configuration, resolves launches,
serves MCP endpoints, runs stdio servers, holds credentials and refreshes OAuth tokens, and
serves the management API the CLI uses. The **state directory** is its identity: one state
directory has one daemon and belongs to one root configuration. It holds `state.db` (local
configuration, launch records, encrypted secrets, the daemon's port and revocations). The cache
holds packages, generated artifacts, `cache.db`, and the daemon's runtime files.

### Harness adapters

An **adapter** integrates one built-in harness: which invocation modes it has, how skills,
instructions, MCP servers, and settings reach it, where its sessions are stored, and how to
resume one. The rest of agx consults a registry instead of naming harnesses. **Shims** are
executables named after harness definitions, so a definition works from any shell or tool.

### The MCP platform

- **Endpoints.** Each launch gets one endpoint per selected server on the daemon,
  `/launch/<id>/mcp/<server>`, authorised by its grant. Separate endpoints keep each server's
  identity, tools, and instructions.
- **OAuth.** An HTTP server without `auth` uses OAuth on demand: a `401` with protected
  resource metadata marks it `needs-auth`, `agx secret login` signs in through the browser, and
  the daemon refreshes tokens.
- **Shared processes.** A stdio server may opt in to one process per directory, repository, or
  user, multiplexed between every launch that uses it.
- **Skills and instructions from MCP servers.** A server with `skills: true` serves skills
  that agx delivers as native skills to harnesses that cannot load them; a server with
  `instructions: true` has its instructions delivered through the harness's instruction
  channel. agx follows the server's change notifications.
- **Launch context.** An HTTP server may ask for the launch's directory, Git remote, launch ID,
  harness, and scope tags, sent as request headers.
- **Built-in agx server.** Every launch gets a built-in `agx` server: browse resources, save
  configuration, attach a server to the running launch, search tools, and call them.
- **On-demand calls.** `agx mcp tools`, `agx mcp call`, and `agx mcp types` reach the same
  servers from a shell or a script, with the daemon holding credentials.
- **ACP agents.** agx relays the Agent Client Protocol between a client and any ACP agent,
  giving each session its directory's MCP servers and instructions.

## How a request flows

```mermaid
flowchart LR
    user(["User"])
    tool(["Editor, T3 Code,<br/>ACP client"])
    subgraph client["agx client"]
        cli["agx CLI"]
        shim["shim<br/>(named after a definition)"]
        wrapper["wrapper"]
    end
    subgraph daemon["agxd (one per state directory)"]
        api["management API<br/>(Connect)"]
        endpoints["MCP endpoints<br/>/launch/id/mcp/server"]
        agxmcp["built-in agx server"]
        auth["credentials and OAuth"]
        stdio["stdio MCP processes"]
    end
    harness["harness<br/>(Codex, Claude Code, Pi,<br/>ACP agent)"]
    opencode["OpenCode with<br/>the agx plugin"]
    upstream["remote MCP servers,<br/>hub"]
    state[("state.db,<br/>keychain key")]

    user --> cli
    user --> shim
    tool --> shim
    shim --> wrapper
    cli --> wrapper
    cli -- "configuration, secrets,<br/>sessions, tool calls" --> api
    wrapper -- "prepare, renew,<br/>attach, finish" --> api
    wrapper -- "starts" --> harness
    harness -- "HTTP MCP + grant" --> endpoints
    harness -- "HTTP MCP + grant" --> agxmcp
    opencode -- "resource lease" --> api
    opencode -- "HTTP MCP + grant" --> endpoints
    endpoints --> stdio
    endpoints --> auth
    auth -- "HTTP + credential" --> upstream
    api --- state
    auth --- state
```

The user runs `agx <harness>` or a shim. The wrapper asks the daemon to prepare a launch for the
current directory; the daemon resolves the configuration and returns native arguments, generated
files, and a grant. The wrapper starts the harness and keeps the launch's lease alive. The
harness talks to its MCP endpoints with the grant; the daemon checks it, adds the server's
credential, and forwards the request to a stdio process or the remote server.

## Main trade-offs

- **A daemon instead of a library.** Central ownership of MCP sessions, processes, and OAuth
  refresh means credentials never leave one process and stdio servers can be shared, at the
  cost of a background process every launch depends on. Launches survive daemon restarts so
  that this dependency does not cost running agents their servers.
- **HTTP MCP proxy instead of per-server connectors.** Every harness reaches servers over its
  native HTTP MCP support. A harness without HTTP support (some ACP agents) gets a small stdio
  bridge (`agx mcp bridge`) back to the same endpoint.
- **Native delivery per harness instead of a common format.** Each adapter knows its harness's
  flags and file layouts, which costs code per harness, but harnesses load agx resources
  exactly as they load their own.
- **Local configuration in SQLite, overlays in YAML.** Commands get transactional, revision-
  checked edits without rewriting hand-written files; YAML stays reviewable and portable, and
  wins where both define a name.
- **Running launches follow configuration, partly.** MCP servers change under a running launch;
  skills, instructions, arguments, and settings a harness loaded at start do not, because the
  harness cannot reload them. Resource leases follow fully.
- **Opt-in sharing and fetching.** Sharing stdio processes, fetching skills or instructions
  from servers, and sending launch context are all off by default: each changes what a server
  sees or costs a connection, and only the user knows when that is safe.
- **One user, one boundary.** Management authority is a token any process of the user can
  read. Scoping a launch to its servers is a convenience, not a sandbox.
