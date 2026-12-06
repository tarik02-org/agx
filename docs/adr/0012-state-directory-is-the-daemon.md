# 0012. The state directory is the daemon's identity, and it keeps its databases open

Status: accepted.

## Context

agx keeps durable data (local configuration, launch records, encrypted secrets, the daemon's
port and revocations) and rebuildable data (session-file metadata, MCP icons). Several writers
touch them: CLI edits, wrappers recording launches, OAuth refreshes. Hand-written JSON stores,
append logs, and file locks reimplemented database behaviour separately in each place.

Earlier, each root configuration had its own daemon but all of them shared one state database,
which forced cross-daemon locks around every OAuth refresh and a configuration column on every
daemon row. Opening the database per operation also made the daemon contend with itself: a
credential read that lost to a write failed, and a harness dropped the MCP server it was using.

## Decision

**SQLite, owned by the daemon.** Durable state lives in `<state>/state.db`, rebuildable data in
`<cache>/cache.db`, through `modernc.org/sqlite` (no cgo). Embedded Goose migrations define
both schemas and sqlc generates typed queries from them. A newer schema is refused by an older
binary; upgrades take a migration lock file and each migration is transactional. Only `agxd`
links the storage packages; the `agx` client reads and writes through the management API.

**One state directory, one daemon, one root configuration.**

- The daemon holds `<state>/daemon.lock` for its whole life, so no second daemon uses the state
  directory, even through another cache.
- Runtime files (discovery `daemon.json`, the startup lock, `daemon.log`) live in
  `<cache>/runtime/<hash>/`, named after the state directory's canonical path. Clients find the
  daemon from the path alone and never open the state directory.
- `state.db` records the root configuration it belongs to; the first daemon to open an empty
  database binds it. A daemon or client of another root refuses to use it and says to set
  `AGX_STATE` (and `AGX_CACHE`) for the second configuration.
- `AGX_STATE` chooses the state directory; a non-default `AGX_CACHE` keeps state beside the
  cache. Daemons of different state directories run side by side and may share the cache.

**Databases open once.** `agxd` opens both databases at startup, ensures their schemas and
write-ahead logging, passes the handles to the stores, and closes them after shutdown has
stored what it still holds (such as OAuth tokens refreshed during the grace period). Write
transactions begin immediate, read-only ones deferred; a small connection pool lets reads run
beside a writer and queues further writers in Go instead of failing on the busy timeout.

## Consequences

- No cross-daemon coordination: no per-credential lock files, no rereads around a refresh, no
  configuration columns on the daemon's rows.
- A daemon that cannot open either database does not start. A corrupt state database is an
  error, never silently replaced; a corrupt cache also stops the daemon until it is removed.
- Discovery, the locks, resource contents, artifacts, and portable lockfiles stay files.
- Upgrading from a version where daemons were per configuration: a starting daemon stops the
  earlier daemon of its configuration (found through the old runtime directory's lock), and the
  migration to schema 8 keeps only the bound configuration's rows. A shared database with rows
  of several roots binds to the default root. This path can go once no installation predates it.

## Alternatives rejected

- **JSON and JSONL stores with file locks:** each store reimplements transactions.
- **One shared state database for every configuration:** guards against a situation nobody
  wanted, and every new kind of shared row needs its own scoping.
- **A state directory per configuration under one root:** relocates existing data and still has
  to choose which configuration takes the shared logins.
- **Runtime files in the state directory:** clients would open it, and ephemeral files would sit
  beside data worth keeping.
- **Opening per operation with retries, or one connection per database:** keeps the startup work
  per call, or makes every read wait for any write.
