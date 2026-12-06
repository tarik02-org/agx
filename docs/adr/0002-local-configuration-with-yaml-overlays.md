# 0002. Keep command edits as local configuration, with YAML as overlays

Status: accepted.

## Context

Commands (`agx mcp add`, `agx skill add`, `agx use`), the built-in `agx` MCP server, and a web
UI all change configuration. Writing their edits into hand-written YAML meant choosing a
writable fragment, preserving comments and layout, planning file diffs, and comparing hashes
before applying, while generated or read-only fragments (Nix store, Home Manager) could not be
written at all. Declarative configuration still needs to be portable and reviewable.

## Decision

**Local configuration** is a set of relational tables in the state database, with a monotonic
revision. Definitions have typed columns and ordered child rows (commands, injected values,
argument groups, selections); scope rules, harness filters, package locks, and dependency edges
have their own rows. Native harness settings and skill front matter stay JSON, because their
schemas belong to other tools.

**Edits are semantic and go through the daemon.** `UpdateConfiguration` takes an ordered batch
of changes and an expected revision. The daemon validates the result with the same loader that
reads YAML, together with packages and overlays, and commits in one transaction; a stale
revision or a validation error writes nothing. Injected values travel as `$env`, `$file`, and
`$secret` objects. Configured resource files have their own write RPC. The CLI reads local data
through RPC; it never opens the database.

**Precedence.** Local data loads first, then YAML fragments as overlays. A YAML definition
replaces a local definition of the same ID as a whole, harnesses included. Scope rules keep
directory specificity; at equal depth YAML rules follow local ones. agx refuses to edit a
YAML-owned or package-owned definition and names its source; removing the overlay reveals the
local definition beneath it.

**Promotion is explicit.** `agx config export` prints local definitions and rules as a YAML
overlay, turning `$env`-style objects back into tags. Nothing mirrors edits into YAML.

**Packages.** Local packages keep their lock entries in the same transaction as their
declarations; YAML packages keep portable lockfiles. Fetching may fill the content cache before
a local transaction commits. An edit that needs changed overlay locks requires `agx install`.

## Consequences

- Commands never touch a user's YAML and work when every fragment is read-only.
- Concurrent edits fail instead of losing a writer's change.
- A configuration lives in two places; `explain` shows which one decided each resource.
- Configuration watches compare the local revision, so unrelated writes (credentials, launch
  records) do not trigger a reload.
- `agx config validate --yaml-only` checks overlays alone, without a daemon, for builds.

## Alternatives rejected

- **Editing YAML in place** with a node-tree editor and diff previews: fragile around comments
  and layout, needs a placement policy, and fails on read-only fragments. agx did this before;
  the engine was removed.
- **YAML and a database both mutable:** two authorities for one definition.
- **Deep-merging local and YAML definitions:** hard to tell which fields a declaration controls.
- **Secret values in the configuration document:** they belong in the encrypted store.
