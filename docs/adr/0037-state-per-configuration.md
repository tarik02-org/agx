# Each configuration has its own state

Status: accepted. Revises ADR 0036, where daemons of different configurations shared `state.db`,
and ADR 0026, where one keychain item `master-key` held the key of every stored secret.

Each canonical root configuration path has its own daemon, with its own runtime directory, but
all of them shared one `state.db` per user: local configuration, launch records, the daemon's
port and revocations, and the encrypted secret store with OAuth logins. Sharing it was the only
reason daemons had to coordinate. An OAuth refresh took a file lock per credential, read the
store again before and after refreshing in case another daemon had rotated the refresh token,
and the daemon's own rows carried the configuration they belonged to. Several daemons sharing
state was never wanted.

## Decision

State lives in `<state-root>/<root-hash>/state.db`, where `root-hash` is the hash that already
names the runtime directory and `<state-root>` is what used to hold `state.db` (`AGX_STATE`, or
`<cache>/state` beside a cache other than the default, or `agx` in the XDG state directory). One
daemon owns each state database. The package and artifact cache stays shared: it is
content-addressed and immutable.

The secret store's key is in the keychain item `master-key-<root-hash>`, so configurations never
take or replace each other's key.

Removed with the sharing: the per-credential lock files and the store's `Lock`, the rereads of
the store around an OAuth refresh, and the configuration columns of the daemon's port,
revocations and launch attachments. Within one daemon, the per-credential mutex still serializes
refreshes, logins and logouts, and a refused or unsaved refresh is still remembered.

## Migration

A daemon whose state directory has no `state.db` yet copies the shared `<state-root>/state.db`
into it, with SQLite's `VACUUM INTO`, if its configuration used that database: the default root
if its daemon ever ran with it, or else the only configuration whose daemon did. The copy drops
the port, revocations and launch attachments of other configurations; their local configuration
stays in it, keyed by root and never read. When that store first needs its key and finds no
`master-key-<root-hash>`, it takes the shared `master-key` and saves it under its own item.

The shared `state.db` and the `master-key` item are left as they were, for agx versions before
this one and for copying by hand. Only one configuration adopts the shared database because a
copy for each would leave one rotating OAuth refresh token with several daemons, and servers that
detect its reuse revoke the login.

## Consequences

OAuth logins and stored secrets belong to a configuration. A second configuration logs in and
stores its secrets separately, and keeps its own launch records. Configurations other
than the adopting one start empty; to keep the shared data for one, stop its daemon and copy
`<state-root>/state.db` into its state directory before it starts again.

## Considered options

- Keep one database and its coordination. Rejected: it guards against a situation nobody wanted,
  and each new kind of shared row needs its own scoping.
- Copy the shared database to every configuration. Rejected: their copies of one refresh token
  would race as before, now without a lock.
- Move the shared database instead of copying it. Rejected: an older agx, or another configuration
  wanting the data, would find nothing.
