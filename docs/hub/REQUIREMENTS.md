# Requirements

agx hub is a self-hosted hub for coding-agent harnesses on many machines. Each harness connects to one MCP endpoint and gets the upstream MCP servers, skills, instructions and prompts selected for its org, team, user, client and project. Logins and credentials live once, on the hub.

Out of scope: running stdio MCP servers (external HTTP servers only; a stdio server can later run beside the hub in the cluster), YAML or GitOps configuration, a first-party agx integration (agx treats the hub as an ordinary MCP server), per-user encryption keys.

## 1. Users and sign-in

- Multi-user, on Better Auth, wrapped in Effect services.
- Sign-in with external OIDC providers, passkeys, and email and password with an optional TOTP second factor (backup codes included).
- Registration by invite only. With no email delivery, an address proves nothing: a password account needs the invitation link (its ID) for that address, or, for the first owner on an empty database, the bootstrap token.
- The hub is an OAuth 2.1 authorization server (with dynamic client registration) for harnesses connecting to its MCP endpoint.
- Better Auth migrates its own tables; everything else uses the `@effect/sql` Migrator.

## 2. Clients

- A client is where a user runs harnesses (a laptop, a CI job, an agent host), with a name, a stable slug made from it, its own context signals, tool loading and manage permission.
- Every client credential belongs to a client and carries no settings of its own.
- MCP OAuth: the consent page asks to pick an existing client or create one.
- API tokens: created per client.
- No separate device flow.

## 3. Context and scoping

- A session context is typed: `{ path, gitRemote? }` on the session's client or `{ gitRemote }`, plus context signals from three sources: the harness (`harness:<name>` from the launcher's `X-Agx-Harness` header, else the MCP client name, normalized; `harness-def:<definition>` from `X-Agx-Harness-Definition`), the client (`client:<slug>` and its own signals) and the request (`X-Agx-Signals` / `X-Agx-Tags`, `hub_set_context`, or per request in `_meta`).
- The context is trusted. A launcher sends it in request headers; the agent changes it with a `hub_set_context` tool, which wins over them; the hub then recomputes the selection and sends `tools/list_changed`. A context is kept per session: a client credential, plus the launch a launcher names in `X-Agx-Launch`.
- Named contexts define reusable places as an OR of match clauses (paths, Git remotes, signals).
- A rule is a named, toggleable, prioritized object with an owner (org, team or user), optional named context + inline conditions, target lists (`on`, `offer`, `off` over resources, bundles, labels), and optional standalone or scoped MCP tool policy tightenings (`<serverId>`, `label:<label>`, `*`). Multiple named rules may coexist at the same scope.
- Order: org → team → user tiers. Within one tier, strict domination (higher priority, more conditions, or deeper pattern on the same dimensions) wins; orthogonal or equal-scope rules resolve as `off` > `offer` > `on`. Every inclusion and removal keeps its provenance (rule name, description, context, owner, matched signals/patterns), so the hub can explain why a resource is present.
- What a team assigns cascades with a mode:
  - `enforce`: always on, a member cannot remove it;
  - `default`: on, a member may remove it;
  - `optional`: off, a member may add it.

## 4. Configuration

- Stored in the database only. The target is a good UI and API; no file formats.
- Resources: MCP server, skill, instructions, prompt, and the memory switch.
- Presets are bundles: named selections of resources, which may include other bundles.
- Effect Schema is the source of truth for domain types.

## 5. Upstream MCP servers

- Streamable HTTP servers only.
- Auth: none, a static token or header, OAuth with dynamic client registration or a static client, PKCE, refresh.
- Loopback-only OAuth providers: the hub builds the authorization URL with `redirect_uri=http://localhost:<port>/callback`; after sign-in the browser fails to load localhost, the user pastes that URL into the hub, and the hub checks `state` and exchanges `code` with its PKCE verifier.
- Credentials are personal (each user signs in) or shared by a team (a service account).
- MCP protocol through the official TypeScript SDK (`@modelcontextprotocol/server` and `client` v2), behind an Effect wrapper.

## 6. Tool aggregation

- Two tool loading modes per client, not per server: native (tools listed under a namespaced name, the default; harnesses may load them on demand themselves) and search (`hub_search_tools` and `hub_call_tool`). Code mode later.
- Per-tool, wildcard pattern, and MCP annotation-aware (`readOnly`, `write`, `destructive`) policy `allow` / `ask` / `block` with one-click presets, and an audit log of calls (kept 90 days by default). Kept minimal.

## 7. Skills

- Import from Git: repository, path and ref, locked to a commit.
- Automatic updates by a background worker, per source: pinned, track a branch, or follow semver tags.
- Content-addressed store: blobs by SHA-256 plus a tree manifest per skill version.
- Blobs live in PostgreSQL, which the deployment needs anyway: no volume or bucket to run.
- Served through the MCP Skills extension (`skills/list`, `skills/get`, `skill://` resources), with tools as the fallback for clients without it.

## 8. Teams

- One organization per hub: a person or a small team. Users cannot create or delete one; the data stays organization-scoped.
- Org → teams → members; roles owner, admin, member; invites.
- A team assigns bundles with the cascade modes of section 3; its shared credentials are used for its members.

## 9. Encryption

- One root secret from the environment, from which every key is derived (HKDF-SHA-256, one per purpose): the master key, and Better Auth's secret.
- The master key seals with AES-256-GCM, the record's ID as associated data.
- Every encrypted value stores its `key_version`, so rotation can come later without migrating data.
- Encrypted: upstream tokens, refresh tokens, secrets. Instructions are not secrets and stay plain.

## 10. Stack

- Backend: Effect 4, `@effect/platform-node`, PostgreSQL through `@effect/sql-pg`.
- API: Effect `HttpApi`, one contract in `@agx-hub/domain` for the public API (OpenAPI generated from it) and the web app (`HttpApiClient`, no codegen). Live updates over server-sent events. No RPC unless two-way streaming appears.
- Web: TanStack Start in SPA mode, Router, Query, Form; shadcn on Base UI with one simple theme.
- Tooling: pnpm, vite-plus, `@effect/tsgo` with Effect diagnostics as errors, strict TypeScript.

## 11. Deployment

- One Docker image (it may be built with Nix) plus PostgreSQL; any number of replicas may share the database (token refreshes, cancellations, change notifications and cleanup work across them).
- OpenTelemetry traces and metrics.
- No NixOS module.

## 12. Memory

Details in [memory.md](memory.md).

- Memories agents keep between sessions, private to a person and scoped to everything, a client, a Git remote, a named context or a path on a client.
- Opt-in through rules, as a resource.
- A generated catalog in the server instructions; bodies read on demand.
- Dreaming (merging, correcting and pruning memories) by an agent with a skill agx hub serves, started by a person. agx hub calls no model.
- Writes to global memory and deletions ask first; changes can be undone while history is kept.
