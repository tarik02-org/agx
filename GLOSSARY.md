# agx

agx composes reusable agent resources according to the directory where a
harness runs.

## Language

**Root configuration**: The YAML file (`agx.yaml`, `AGX_CONFIG`) that lists
fragments and holds daemon settings, and nothing else.

**Daemon**: `agxd`, the per-user background process that serves launches, MCP
endpoints, credentials, and the management API for one state directory.

**Local configuration**: Definitions and scope rules managed through agx commands
for one root configuration.

**State directory**: Where local configuration, launch records, and secrets are
kept; it has one daemon and belongs to one root configuration.

**Overlay**: Declarative configuration that takes precedence over local
configuration; a same-name definition replaces the local definition as a whole.

**Fragment**: A portion of declarative configuration listed by the root, such as
personal, work, or machine-specific settings.

**Scope**: A rule that adds resources to, or removes resources from, the
configuration inherited by a directory and its descendants; a scope without a
directory applies everywhere, before every directory scope.
_Avoid_: Environment, profile

**Skill**: A reusable workflow described by `SKILL.md`, together with its
supporting scripts, references, and assets.

**Instructions**: Guidance applied to a launch without requiring skill invocation.

**System prompt edit**: A definition under `system_prompts` that appends to,
prepends to, replaces, or patches a harness's default system prompt (its _base_)
or the text a host application adds to it (its _host_ text). Selected like
instructions.

**Captured default**: A harness's own default system prompt for one version and
model, which agx reads once and caches so that patches and prepends can apply to
it. _Avoid_: base prompt dump.

**Package**: A versioned distribution unit containing skills, instructions,
MCP definitions, or bundle definitions.

**Bundle**: A named selection of skills, MCP servers, and instructions.

**Inline definition**: A skill, instructions, or MCP server defined inside a
selection list rather than its top-level section; its ID shares the top-level
ID space and cannot be redefined.

**Generated skill**: A skill written in configuration with `content` and
optional supporting files.

**Anonymous package**: The Git source of a skill or instructions definition,
fetched and locked like a package under the resource's kind and ID.

**Pinned source**: A package or Git source whose content is fixed by a full
commit `ref`, a content `hash`, or a `/nix/store` path, so it needs no lock entry.

**MCP server**: A named entry in the `mcp` configuration section: an MCP server
together with the account and settings used to reach it, so `github-work` and
`github-personal` may point at the same server.
_Avoid_: Connection

**On-demand MCP server**: An MCP server with `load: on_demand`: launches select
it as usual, but harnesses do not get it in their tool list; agents reach it
through the built-in agx server or with `agx mcp call`. The opposite is a native server.
_Avoid_: Lazy server

**MCP skill**: A skill an MCP server with `skills: true` serves over the MCP
Skills extension, selected as `<server>/<name>`. Harnesses with
`mcp_skills: materialize` get it as a native skill; others load it over MCP or
not at all.
_Avoid_: Remote skill, hub skill

**Launch context**: What an HTTP MCP server may ask to learn about a launch
(directory, Git remote, launch, harness, scope tags), sent as request headers.

**Built-in agx server**: The MCP server offered to each launch for browsing
resources, saving configuration and using temporary attachments.

**Temporary attachment**: An MCP server added to one running launch, available
until that launch ends, without changing its saved configuration.

**Call scope**: The MCP servers `agx mcp tools` and `agx mcp call` reach: a
launch's, through its grant, or the servers selected for a directory, or every
configured server with `--all`.

**Snapshot**: The resolved selection of resources and settings for a directory
and harness at a point in time.

**Launch**: A leased use of a directory's configuration, associated with a harness
process or held by a configuration consumer independently of a process. Its MCP
servers follow the current configuration; a process launch keeps the snapshot its
harness loaded for everything else.
_Avoid_: Session (a session is the conversation a launch may hold or resume)

**Thread launch**: A launch for one thread or session of a harness process that
serves many (Codex app-server, an ACP agent), with its own directory, MCP
endpoints, and grant; it shares its parent's lease.

**Resource lease**: A launch that grants configuration resources to a consumer
without starting or managing a harness process. Its content follows the
directory's current configuration too.

**Launch grant**: Authorization to use a launch's MCP servers and manage resources
through its built-in agx server until the launch ends.

**Lifecycle credential**: Authorization held by a wrapper or integration to
renew or finish one launch, separate from its launch grant.

**Secret**: A definition of how a credential is obtained: under `secrets`, shared
through `!secret`, or inline in an MCP server's `auth`, where it belongs to that
entry and takes its ID.
_Avoid_: Auth source

**On-demand OAuth**: The OAuth secret of an HTTP MCP server without `auth`, which
needs a login only once the server answers with an authorization challenge.

**Injected value**: A configuration value written with `!env`, `!file`, or
`!secret` and resolved at launch; snapshots and explanations keep only the tag.

**Harness**: A coding agent that consumes agx configuration. A harness definition
extends a built-in with resource selection and optional process settings.

**Adapter**: The integration of a built-in harness. Its optional capabilities
cover native resource delivery, process launching, thread relaying, settings,
and access to native sessions.

**Session**: A conversation stored by a harness in its own store, which the
launcher lists and resumes; agx records which harness definition started it.
_Avoid_: Thread, rollout, transcript

**Shim**: An executable named after a harness definition that runs agx as that
definition, so the definition works from any shell or tool.

**Mode**: The kind of invocation an adapter recognizes, such as interactive,
non-interactive, or a protocol server; argument groups apply per mode.
