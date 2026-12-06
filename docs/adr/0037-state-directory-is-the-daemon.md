# The state directory is the daemon's identity

Status: accepted. Revises ADR 0028 and ADR 0036, where daemons of several root configurations
shared one `state.db`, and ADR 0016, where the daemon's rows were scoped by configuration.

Each canonical root configuration path had its own daemon, with a runtime directory named after
it, but all of them shared one `state.db` per user: local configuration, launch records, the
daemon's port and revocations, and the encrypted secret store with OAuth logins. Sharing it was
the only reason daemons had to coordinate. An OAuth refresh took a file lock per credential and
read the store again before and after refreshing, in case another daemon had rotated the refresh
token, and the daemon's own rows carried the configuration they belonged to. Several
configurations sharing state was never wanted.

## Decision

A state directory has one daemon and belongs to one root configuration.

- **Ownership:** the daemon holds `daemon.lock` in the state directory for its lifetime, so no
  second daemon uses it, even one reaching it through another cache.
- **Runtime files:** discovery, the startup lock and the log stay ephemeral, in
  `<cache>/runtime/<state-hash>/`, named after the state directory's canonical path instead of
  the configuration's. Clients find the daemon from the path alone and never open the state
  directory, which holds only data worth keeping.
- **Binding:** `state.db` records the root configuration it belongs to: for an empty database,
  the first daemon's that opens it. A daemon of another root refuses to start, and a client of another root that finds the daemon
  refuses to use it. Both say to give the second configuration its own state directory with
  `AGX_STATE`, and its own cache with `AGX_CACHE` to keep it fully apart.

Running a second configuration takes a root and a state directory (`AGX_CONFIG` and
`AGX_STATE`). Setting only `AGX_CACHE` still moves state beside the cache. Daemons of different
state directories run side by side and may share the content-addressed cache. The keychain item
`master-key` keeps the key of every state directory's secret store.

Removed with the sharing: the per-credential lock files and the store's `Lock`, the rereads of
the store around an OAuth refresh, and the configuration columns of the daemon's port,
revocations and launch attachments. Within one daemon, the per-credential mutex still serializes
refreshes, logins and logouts, and a refused or unsaved refresh is still remembered.

## Migration

The existing `state.db` stays where it is. Schema 7 records nothing; before schema 8, the daemon
opening it binds it only if it belongs to the daemon's root:

- rows of several roots, which their daemons shared: the default root configuration (the
  canonical default path, whatever `AGX_CONFIG` says), even when it has no rows;
- rows of one root: that root, default or not;
- no rows: the daemon's root.

Any other root gets the binding error and leaves the database untouched. Schema 8 then drops the
rows of other configurations from the daemon's tables and their local configuration, and keeps
the bound one's. Without the rule, a script running agx with a temporary `AGX_CONFIG` could
claim the shared database first and drop the default configuration's local definitions. Secrets, OAuth logins and launch
records were never scoped by configuration and stay. Local configuration keeps its `root` key:
dropping it means rebuilding every local table and its foreign keys for no behavior, and the
binding already rules out other roots.

## Consequences

A daemon of an earlier agx runs in the runtime directory named after its configuration, which
newer clients no longer read, and must not use the state database while a newer daemon migrates
it. Before it opens the state database, a starting daemon finds the earlier one of its
configuration by that directory's startup lock, stops it through its discovery as
`agx daemon stop` would (the discovery format and `Stop` request are unchanged), and waits up to
five seconds for it to exit. One that does not exit keeps the new daemon from starting, with an
error saying to stop it with that version's `agx daemon stop`. The earlier daemon removes its own
discovery as it stops; nothing else in its runtime directory needs removing, as it lives in the
cache. This one-time upgrade path goes once no installation predates this record.

Of a shared database, only the default configuration's local configuration survives;
another configuration that used it starts over in a state directory of its own. A database one
root used belongs to it even when it is not the default, and the default root then needs a state
directory of its own.

## Considered options

- A state directory per configuration under one state root, adopting the shared database for
  one of them. Rejected: it relocates the existing user's data and its keychain key, and still
  has to choose which configuration takes the shared logins.
- Keep one database and its coordination. Rejected: it guards against a situation nobody
  wanted, and each new kind of shared row needs its own scoping.
- Runtime files in the state directory. Rejected: a client would open the state directory, and
  ephemeral files would sit beside data worth keeping. The state directory's own lock covers a
  second cache instead.
