# The daemon keeps its databases open

Status: accepted. Revises ADR 0028, where connections and databases opened only when used, in
the rollback journal.

Every store operation used to open `state.db` or `cache.db`, run the private-permission check,
create the file, compare the schema version and possibly migrate, then close it again. The
daemon's own operations thus contended as separate connections. A credential read that lost to a
concurrent write failed, the daemon answered a harness 401, and the harness dropped that MCP
server for its session.

`agxd` opens both databases once at startup, ensures their schemas and write-ahead logging
there, and passes the handles to the stores. It closes them after shutdown has stored what it
still holds, such as OAuth tokens refreshed during the grace period. Only the daemon links the
stores, so nothing else opens a database in normal use; tests and end-to-end checks open their
own handles.

Write-ahead logging lets readers run beside a writer, so each handle pools a few connections.
Write transactions begin immediate: a read-modify-write transaction holds the write lock from its
start instead of failing to upgrade a read. Read-only transactions begin deferred and never wait
for a writer. SQLite admits one writer at a time and makes the others wait in its busy handler,
which gives up after the busy timeout; the small pool keeps further writers queued in Go, without
that deadline.

The state directory belongs to the user, while each configuration has its own daemon, so daemons
of different configurations still share `state.db` and `cache.db`. They coordinate through SQLite
as before: write-ahead logging, the busy timeout, and the migration lock for upgrades. SQLite
switches a database to write-ahead logging only while no other connection holds it, so a daemon
starting beside another one that holds a database in the rollback journal leaves the switch to a
later start.

A daemon that cannot open either database does not start. A corrupt durable database remains an
error (ADR 0028); a corrupt cache now stops the daemon too, where it used to degrade session
listings and icons, until it is removed.

## Considered options

- Keep opening per operation and retry failed reads. Rejected: it keeps the repeated startup
  work and treats contention the daemon causes itself.
- One connection per database. Rejected: every read would wait for any write in the same
  daemon, which is the contention this removes.
- Separate reader and writer handles. Not needed: immediate write transactions and the pool limit
  give the same ordering with one handle per database.
