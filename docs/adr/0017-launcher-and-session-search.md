# 0017. Open a launcher with session search, reading sessions from the harnesses' own stores

Status: accepted.

## Context

Starting a harness and finding an earlier conversation are the two most common actions. Each
harness keeps its sessions in its own store and its own format, and sessions started without
agx should be found too. Resuming a session should apply the same resources and the same
harness definition it started with. Histories reach tens of megabytes, so listing must not parse
whole transcripts every time.

## Decision

**The launcher.** `agx` without arguments, on a terminal, opens a full-screen launcher: one
search field over harnesses (to start in the current directory) and sessions (to resume). Tab
toggles sessions between this directory and all. Harnesses draw at once; sessions load
asynchronously. `agx sessions [query]` lists the same results without the launcher. Without a
terminal, bare `agx` prints help.

**Sessions from native stores.** Adapters that implement `SessionStore` locate their store
(honouring `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, Pi's session settings) and parse it. The
directory comes from the session's own metadata, canonicalized like scope directories. Parsers
read at most the first 1 MiB and the last 64 KiB of a file; titles and first messages are short
excerpts and nothing else of a transcript is kept. Subagent sessions are skipped. Stores are
only read. Integrations such as the OpenCode plugin publish their sessions instead
(`SessionProviderService`).

**Indexing in the daemon.** The client resolves its store roots and sends them; the daemon
parses with a cache in `cache.db`, keyed by store and file and valid while size and modification
time are unchanged. It returns a cached listing first, then a fresh one; concurrent callers
share a refresh. Failed stores keep their previous entries. Listing sessions starts the daemon
like any other command that needs it.

**Launch records.** Wrappers record each managed launch (definition, built-in, store, directory,
start and finish) in `state.db` through `RecordLaunch`. A session belongs to the latest launch
of the same built-in, store, and directory whose window contains the session's start (5 seconds
either side of the launch, or 24 hours when the wrapper never finished); a new Claude launch
pre-assigns its session ID. A recorded session resumes with its definition while it exists;
others with their built-in.

**Resuming** changes to the session's directory and runs the normal launch path with the
adapter's resume arguments, so the directory's resources apply.

## Consequences

- Sessions started without agx appear and resume through agx.
- A cache wipe loses only parsing work; launch associations live in the state database.
- Search is fuzzy within one field at a time (harness, title, first message, directory).

## Alternatives rejected

- **An agx-owned session store:** would miss sessions started without agx and duplicate data.
- **Matching sessions to launches by a fixed time window:** Claude stamps a session at its first
  message, and one launch can create several sessions.
- **Fuzzy matching across fields:** scattered letters matched nearly everything.
- **Parsing in the client on every listing:** slow on large stores; the daemon shares the work.
