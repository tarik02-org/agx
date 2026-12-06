# 0011. Launches follow their directory's configuration; integrations take resources as leases

Status: accepted.

## Context

Two kinds of consumers use configuration. A harness process agx starts loads its files,
arguments, and native tool list once. An integration running inside a harness (the OpenCode
plugin) needs resources even when agx did not start its process, may map its workspace into
the configuration's namespace, and can reload catalogs at runtime. Configuration changes while
both run: a server is added, a credential changes, a skill is edited. Asking consumers to
prepare a second lease per change opened windows with two live leases.

## Decision

**Resource leases.** `ResourceService` resolves a scope directory and prepares a lease without
an executable, arguments, installation, or session files. Skills come as relative paths,
bytes, executable flags, and a content digest; instructions as text. The scope directory is in
the configuration's namespace and need not exist on the daemon's host; a separate
`mcp_directory` is required when MCP processes inherit a working directory or share per
directory or repository. Leases reuse renewal, revocation, and attachment (ADR 0010).

**Reconciliation.** The daemon resolves each running launch's directory once a second, and at
once after an edit committed through it, and reconciles the launch's MCP endpoints in place:

- A server keeps its endpoint while its definition, share root, secret definitions, and inputs
  are unchanged; otherwise it restarts behind the same URL.
- A deselected server's endpoint stops answering (403); selecting it again brings it back at the
  same URL.
- Temporary attachments (ADR 0015) are left alone.
- Configuration that cannot be resolved leaves every launch as it is.

What else follows depends on the launch:

- **A resource lease** also takes the directory's current content and settings. The integration
  holds `WatchResources` open, authorized by its lifecycle token, and gets the lease's resources
  first and then on each change, including an invalid state. The lease keeps its ID, grant, and
  token for its whole life.
- **A process launch** keeps the snapshot its harness loaded (files, arguments, settings,
  native tool list); its view still names that snapshot. A server selected after it started is
  reachable through the built-in `agx` server or `agx mcp call`.
- **A process serving threads** is not reconciled itself; its thread launches are.

Environment inputs: the daemon names the variables the current selection reads; a watch keeps
the inputs it opened with, and a server reading a variable the consumer never sent fails alone.

## Consequences

- Editing a server's definition or logging in again takes effect in running harnesses.
- OpenCode reflects configuration edits within about a second, without a reload command.
- Skills and instructions edited while a process launch runs apply at its next start.

## Alternatives rejected

- **Keeping each launch on its snapshot, and a new lease per change with a handover:** two
  authorizations per change and a lease family to carry revocation across them.
- **Reconciling only on request** (a reload command): the daemon already sees every change.
- **Restarting a process launch to apply what it cannot take:** ends the harness's session;
  deferred to an explicit request.
- **Refusing MCP access when an attached launch's snapshot ID differs:** an edited instruction
  would cut off unchanged servers.
- **Rolling back resources when a catalog reload fails:** with one lease there is nothing to
  return to; the integration retries with the next change.
