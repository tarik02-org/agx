# Troubleshooting

## Start with `agx doctor`

```sh
agx doctor            # checks for the current directory
agx doctor ~/work/app # for another directory
agx doctor --all      # test every MCP server, not only the ones selected here
```

`doctor` prints one line per check, `ok`, `warn`, or `fail`, then the next step
for every problem. It checks:

- that the configuration loads, and from which files;
- that packages are installed, unchanged in the cache, and lockfiles are current;
- each harness: found, and new enough;
- Codex skill plugins, per Codex-based harness definition;
- the daemon: running, the same agx version, serving this configuration;
- every MCP server selected here, by connecting to it;
- secrets, and `sops` when you use it;
- shims: installed and on `PATH`, or definitions already linked to agx on `PATH`.

It changes nothing, except starting the daemon if needed. It exits with status
1 when a check fails.

## Common problems

**"configuration failed to load" or an edit command refuses to write.**
Run `agx config validate`; it names the file and line. Edit commands never
write an invalid configuration, so the message explains what the change would
have broken.

**The configuration stopped loading because of something a command saved.**
For example, a skill added with `agx skill add` whose directory was deleted
since. Remove the definition the message names, such as
`agx skill remove <id> --force`. While the configuration does not load, an edit
is saved only if it changes what is wrong, so repair it one message at a time.
`agx config export` prints what the commands saved, also then.

**A launch warns "package … is not installed; run agx install".**
A package or Git skill is not installed yet, or changed since it was installed
(for example after `git pull` in your configuration repository). The launch
goes on without that package's skills, instructions, and MCP servers; run
`agx install` to get them. Launches never download anything themselves.
`agx config validate` and `agx doctor` list every missing package.

**`agx doctor` says "cache entry … does not match its content hash".**
Something changed the files of an installed package in the cache. Launches
use them as they are. Delete the directory the message names and run
`agx install` to install the package again.

**`agx install` says "git is not on PATH".**
Git packages and Git skills are fetched with `git`. Install it, or add it to
`PATH` for the shell that runs `agx install`. When the daemon installs, it uses
the `PATH` of the shell that started it; `agx daemon restart` picks up a new one.

**An MCP server is missing in the harness.**
Run `agx explain` in that directory to see whether it is selected and which
rule removed it. Harness-specific rules only show with `agx explain --harness
<name>`. The server appears in the harness as `agx-<id>`.

**An MCP server's tools fail with an authorization error.**
Run `agx secret login <id>` for an OAuth server, or store a new token with
`agx secret set <id>` for a `keychain` one. `agx launch show
<launch-id>` shows each server's state in a running session, for example
`needs-auth`.

**An MCP server does not start or answer.**
Run `agx mcp tools <id> --all`: it connects outside any harness and shows the server's
error. For local servers, check that the command is on the daemon's `PATH` (or
use an absolute path), and look at the [daemon log](#logs).

**A changed environment variable, `PATH`, or sops key has no effect.**
The daemon keeps the environment of the shell that started it. Run `agx daemon
restart` from a shell that has the new value. See
[The daemon](daemon.md#its-environment).

**The wrong harness version runs.**
agx runs the harness found on your shell's `PATH` (`which codex` shows which).
Set an absolute `executable` in the harness definition to pin one. `agx doctor`
reports versions that are too old.

**Codex shows no skills.**
Codex loads skills only as plugins: run `agx install`, and check that Codex
plugins are not turned off (`features.plugins = false` in Codex's
`config.toml`). `agx doctor` checks both. agx installs only skills that a rule
selects, so check with `agx explain` that the skill is selected.

**"the daemon runs agx X, which this agx Y cannot use".**
A daemon of an agx with an incompatible protocol is running, and this agx is
not newer, so it leaves the daemon alone. Use the newer agx, or run
`agx daemon restart` to replace the daemon with one of this agx.

**"upgrade agx".**
A newer agx wrote one of agx's own files (package pins), and
this older agx will not overwrite them. Use the newer agx.

**"the agx wrapper started agx again instead of the native harness".**
A link or shim named after the harness, and pointing at agx, comes before the
real harness on your `PATH`. Set the harness's `executable` to the absolute path
of the real binary (see [Harnesses](harnesses.md#which-executable-runs)).

**"daemon unavailable".**
Automatic starting is off (`daemon.autostart: false` or `AGX_NO_AUTOSTART=1`).
Run `agx daemon start`, or check the [log](#logs) if it does not stay up.

**A shim is not found.**
Add `~/.local/share/agx/shims` to your `PATH`, and run `agx shims install`
after adding harness definitions.

**macOS: "agx cannot be opened because the developer cannot be verified".**
Release binaries are not notarized. Remove the quarantine flag the browser
added: `xattr -d com.apple.quarantine /path/to/agx`.

## Logs

The daemon writes `daemon.log` in its state directory's hashed runtime directory:

| Platform | Default log location                                       |
| -------- | ---------------------------------------------------------- |
| Linux    | `~/.cache/agx/runtime/<state-hash>/daemon.log`             |
| macOS    | `~/Library/Caches/agx/runtime/<state-hash>/daemon.log`     |
| Windows  | `%LOCALAPPDATA%\cache\agx\runtime\<state-hash>\daemon.log` |

`agx daemon start` prints the path.

## Starting over

To rebuild disposable caches, stop the daemon and delete the cache directory,
then reinstall. Preserve the state directory: `state.db` holds local configuration,
credentials, and launch history. With an overridden cache, state may live in
`<cache>/state`; preserve that subdirectory before clearing its parent:

```sh
agx daemon stop --force
rm -rf ~/.cache/agx          # ~/Library/Caches/agx on macOS
agx install
```

Stored secrets and OAuth logins live encrypted in `state.db` and survive cache
rebuilds. Remove one with `agx secret logout <id>`, or every stored credential
with `agx secret logout --all`, which preserves configuration and launch history.

## "database … has schema … from an earlier agx"

The state database was written by agx 0.2 or earlier, whose schema this version
does not upgrade. Follow [the daemon's upgrade note](daemon.md#upgrading-from-agx-02): export
local configuration with the earlier agx if you still need it, then move
`state.db` out of the state directory and start again.
