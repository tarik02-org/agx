# 0004. Inject launch-time values with YAML tags; define secrets inline or shared, sops for portability

Status: accepted.

## Context

Some configuration values must not live in files (API keys, tokens) or depend on the caller
(an environment variable of the shell that runs the harness). A configuration directory should
also work as a Git repository restored on another machine, which rules out secrets that only
exist in one machine's keychain. The common case of one MCP server with one account should not
need two declarations.

## Decision

**Three tags.** Values that are resolved at launch use YAML tags:

- `!secret <id>`: a configured secret.
- `!env <NAME>`: the caller's environment. The wrapper forwards only the names the snapshot
  reads, never its whole environment. `AGX_*` names are reserved.
- `!file <path>`: file contents, relative to the declaring fragment.

Tags are allowed in harness `environment` and `args`, MCP `environment`, `headers`, and `auth`,
and a sops secret's `age_key`. Harness `args` accept only `!file`, because command lines are
visible to other processes. Harness `settings` accept only `!file`, read when configuration
loads. Resolved values never enter snapshots, artifacts, `explain`, `--json` output, or logs;
those show the tag and its argument.

**Secret kinds.** A secret says how a credential is obtained: `command` (a helper's output,
cached for a minute), `keychain` (a value set with `agx secret set`, kept in the encrypted
store), `oauth` (a login, refreshed by the daemon; only as an HTTP MCP server's auth), and
`sops` (one value from a sops-encrypted file, through the `sops` executable).

**Inline or shared.** An MCP server's `auth` is one of: omitted (OAuth on demand for HTTP
servers), `none`, a kind shorthand (`keychain`, `oauth`), an inline secret mapping, or a tag.
An inline secret belongs to its server and takes its ID (`agx secret login github`); top-level
`secrets:` are for values several entries share through `!secret`. Inline and top-level secrets
share one ID space for `agx secret`.

**The daemon resolves.** Harness values are resolved while preparing a launch, stdio server
environments when the process starts, and HTTP headers and credentials per request. Passthrough
invocations (`codex login`) ask the daemon to resolve only their configured environment and
arguments. There is no RPC that returns an arbitrary credential.

**sops.** A `sops` secret runs `sops decrypt --extract` without a shell, with a bounded time and
output, an allowlisted environment (`SOPS_*`, `AGE_*`, cloud and Vault credential prefixes,
GnuPG and proxy variables), and an optional `age_key` passed as `SOPS_AGE_KEY`. Decrypted values
are cached in memory by file, key, and age key until the file changes. A missing encrypted file
fails validation: the configuration is portable only with the file committed beside it.

## Consequences

- A configuration repository restores with: clone, provide the sops key, `agx install
  --frozen`, and `agx secret login` for OAuth servers. OAuth tokens stay runtime state because
  refresh tokens rotate.
- A server whose secret is unavailable reports that it needs a login; a launch whose harness needs one
  fails naming it.
- Paths accept `~`; `~user` and `${VAR}` do not exist.

## Alternatives rejected

- **A templating language or `${VAR}` interpolation:** invites logic in configuration.
- **An `{auth: id}` mapping form:** noisier, and cannot appear inside argument lists.
- **Requiring a top-level secret for every authenticated server:** ceremony for the common case.
- **`environment`, `file`, and `daemon_environment` secret kinds:** duplicated the tags, and the
  daemon's environment is an accident of how it was started. They were removed.
- **Linking the sops Go library, or an agx-specific encrypted format:** cloud SDKs in the
  binary, or a format that duplicates sops.
