# Design

How agx hub is put together, for someone new to it. Terms in **bold** are defined in [GLOSSARY.md](GLOSSARY.md); what to build is in [docs/REQUIREMENTS.md](REQUIREMENTS.md); how to run and use it starts at [README.md](README.md).

## 1. The big picture

```mermaid
flowchart LR
  subgraph machines["Machines"]
    H1["Harness<br/>(API token)"]
    H2["Harness<br/>(OAuth grant)"]
  end
  subgraph hub["agx hub (any number of replicas)"]
    MCP["/mcp<br/>stateless streamable HTTP"]
    API["/api + web app"]
    W["workers:<br/>skill updates, cleanup"]
  end
  PG[("PostgreSQL<br/>configuration, contexts,<br/>credentials (sealed),<br/>skill files (blobs),<br/>LISTEN/NOTIFY agx_hub_events")]
  UP["Upstream servers"]
  GIT["Git repositories"]
  Browser["Browser"] --> API
  H1 & H2 --> MCP
  MCP -- "tools, prompts, resources" --> UP
  MCP & API & W <--> PG
  W -- import --> GIT
```

- A hub serves **one organization**, a person or a small team, made with the first owner; nobody creates, deletes or leaves one. Every table stays organization-scoped all the same, so the queries need no rewrite should that ever change. Each person in it is an owner, admin or member ([docs/users.md](users.md#roles)).
- A **harness** connects to one endpoint, `/mcp`, with a harness credential (an API token or an OAuth grant) bound to a **machine**. agx hub computes what that connection gets (its **selection**) and serves it: upstream tools, prompts and resources under namespaced names, skills, the selected instructions as server instructions, and agx hub's own prompts.
- The endpoint keeps no MCP session. A connection's **context** is stored in PostgreSQL, keyed by its credential (plus `X-Agx-Session` when the harness sends one), so any replica can answer any request.
- Replicas share one database. Changes travel as **events** (`NOTIFY` on `agx_hub_events`, also logged in `bus_events` so a replica that reconnects replays what it missed), and every replica tells its harnesses `list_changed`.
- The web app (TanStack Start SPA) and the public API share one `HttpApi` contract (`packages/hub-domain/src/HubApi.ts`). A harness with **manage permission** also gets the **management tools**, which make the same changes the web app makes.

## 2. Three layers per resource

Every **resource** goes through three layers: what it is, how agx hub reaches it, and who gets it where.

| Layer         | Question                   | Lives in                                                                                                                                                                                                                                                                                              |
| ------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definition    | What is it?                | `Resource`: ID, kind (`McpServer`, `Skill`, `Instructions`, `Prompt`), the organization's or personal (`ownerId`; a `draft` goes to nobody), **tags** (people's plus agx hub's `host:`, `repo:`, `source:`), an MCP server's **tool policy**: the only place it is loosened, and its `block` is final |
| Configuration | How does agx hub reach it? | An MCP server's **auth methods**; each user's **connections** (which account, nothing about access); shared **credentials** of the org or a team. A skill's **skill source**, its update policy and the credential it is fetched with                                                                 |
| Inclusion     | Who gets it, and where?    | **Rules** (owner, conditions, action `add` / `request` / `remove`, mode, expiry, targets, **tightenings**), **bundles**, tags as targets, **cascade modes**; per session, **grants**                                                                                                                  |

```mermaid
erDiagram
  ORGANIZATION ||--o{ TEAM : has
  ORGANIZATION ||--o{ RESOURCE : defines
  ORGANIZATION ||--o{ BUNDLE : defines
  TEAM }o--o{ USER : members
  USER ||--o{ MACHINE : owns
  MACHINE ||--o{ HARNESS_CREDENTIAL : "API token / OAuth grant"
  HARNESS_CREDENTIAL ||--o{ CONTEXT : "one per X-Agx-Session"
  CONTEXT ||--|| SELECTION : "resolved into"
  RESOURCE }o--o{ TAG : tagged
  RESOURCE ||--o{ CONNECTION : "MCP server: per user, by name"
  CONNECTION ||--|| CREDENTIAL : "personal credential"
  RESOURCE }o--o{ CREDENTIAL : "auth method Shared (org / team)"
  RESOURCE }o--o| SKILL_SOURCE : "Skill: source + skill name"
  SKILL_SOURCE }o--o| CREDENTIAL : "private repo"
  RULE }o--|| OWNER : "org / team / me"
  RULE ||--|{ TARGET : "batch"
  TARGET }o--o| RESOURCE : "resource (+ connection)"
  TARGET }o--o| BUNDLE : bundle
  TARGET }o--o| TAG : tag
  BUNDLE ||--o{ TARGET : "items (nest)"
  SELECTION }o--o{ RULE : "provenance steps"
```

- **Definition.** A member's own resource is personal: only they get it until an owner or admin shares it with a team or everyone, which makes it the organization's and adds it with a cascade mode (`ShareResource`). The tool policy is `{ default, tools: { <tool>: policy } }`.
- **Configuration.** An MCP server lists one or more auth methods: `None`, `OAuth` (several, by key), `Bearer`, `Headers`, `Shared` (names a credential). A call uses the user's own connection first, else the first shared credential that applies to them (a team's only for its members), else none if `None` is allowed; otherwise the user is asked to connect. A non-`default` connection named by a rule must be the user's own; no shared credential stands in.
- **Inclusion.** An owner has one rule per (conditions, action, mode, expiry); turning something on where that rule exists adds a target to its batch. My setup's switches, the management tools, sharing and access grants all set a state through one transaction (`Configuration.setState`): the targets leave the owner's lasting rules with the same conditions that do otherwise, then join the rule for the new state (an expiring rule leaves the lasting ones alone); given the place it acts for, it adds no rule where the state already holds. A target is a resource (an MCP server optionally with a connection), a bundle (expanded recursively) or a tag (every resource with it at resolve time, including ones tagged later). An `add` or `request` rule may tighten the tool policy of MCP servers it names as targets (`tighten`: by resource, a floor and per-tool policies), never loosen it: a tightening rides on the rule's batch rather than being a fourth action, so it applies exactly where the rule does, and a pure tightening is an `add` of what is on there anyway.

## 3. Computing a selection

```mermaid
flowchart TD
  A["Request on /mcp"] --> B["Context: set_context's, else the X-Agx-* headers'<br/>path on machine (+ its Git remote) | Git remote | none"]
  A --> C["Context tags:<br/>harness:#lt;name#gt; (X-Agx-Harness, else clientInfo) · harness-name:#lt;name#gt;<br/>· machine:#lt;name#gt; + machine tags<br/>· credential's tags · client's (X-Agx-Tags, set_context, _meta agx-hub/tags)"]
  B & C --> D["Matching rules:<br/>every tag group (by key) has a hit,<br/>any path glob matches path or an ancestor,<br/>any remote glob matches host/owner/repo"]
  D --> E["Order:<br/>owner tier (org → teams by name → me)<br/>→ fewer conditions first<br/>→ shallower matched pattern first<br/>→ older first"]
  E --> F["Apply in order, target by target:<br/>add (default / enforce / optional) · request · remove<br/>request or remove of an enforced one → blocked"]
  F --> F2["Session grants turn what ended on request on;<br/>policy = strictest of the server's and every applying rule's tightening"]
  F2 --> G["Selection: selected + requestable + excluded,<br/>each with its steps (provenance), issues"]
  G --> H["Served"]
  H --> H1["MCP servers: tools #lt;id#gt;__tool or search_tools/call_tool,<br/>second connection as #lt;id#gt;-#lt;connection#gt;__tool"]
  H --> H2["Skills: by served name,<br/>name conflicts keep the more specific"]
  H --> H3["Instructions: by order (default 500), then ID;<br/>past the budget, the instructions skill"]
  H --> H4["Prompts: by resource ID"]
  H --> H5["On request: named in the server instructions,<br/>request_access; search_tools/call_tool even for native"]
```

A rule's conditions are `tags` (context tags), `path` (globs matched against the context's path and its ancestors) and `gitRemote` (globs over `host/owner/repo`; a path context matches them with the remote of its repository, when the client sent one). Tags group by their key, the part before the first `:`; tags without a key form one group. A group holds when the context has any of its tags, and every group must hold, so `[harness:codex, harness:opencode, work]` means "from Codex or OpenCode, on a machine tagged work". Any path or remote pattern may match. A rule without conditions always applies. For ordering, each tag group, the path and the remote count as one condition.

Later rules win, so the order above is precedence from weakest to strongest (`SelectionEngine.placeRules`); rules past their expiry do not take part. The cascade mode counts only on org and team additions; a person's own rules and every removal are `default`. Each step records the owner, the condition values that matched, the bundles and tag it came through, the connection, and the outcome (`included`, `enforced`, `offered`, `removed`, `blocked`). Explain, My setup and `get_context` show these steps.

My setup's switches add a resource to, or take it out of, the person's rule for one place: everywhere, this machine, machines with a tag, this project or a context tag (a harness, say). Renaming a machine renames its `machine:` tag in its owner's own rules; deleting it drops it from them, and a rule it was the only machine of.

What is served then depends on the harness credential's **tool loading** (`native` or `search`), on the policy (`block`ed tools are hidden), and on each upstream server being reachable (`get_context` reports failing servers and ones waiting for the user to connect).

### Worked example

Olivia runs Codex on her machine `Work Laptop` (tags: `work`) in `/work/acme/api`. Context tags: `harness:codex`, `machine:work-laptop`, `work`. She is in team Backend.

| #   | Owner        | Conditions                         | Action (mode) | Targets                            |
| --- | ------------ | ---------------------------------- | ------------- | ---------------------------------- |
| r1  | org          | none                               | add (default) | bundle `base` = `github`, `linear` |
| r2  | team Backend | path `/work/acme/*`                | add (enforce) | `sentry`                           |
| r3  | me           | none                               | remove        | `sentry`                           |
| r4  | me           | tags `harness:codex`               | remove        | `linear`                           |
| r5  | me           | tags `work`, path `/work/acme/api` | add           | `github` with connection `work`    |

All five match (`/work/acme/*` matches the ancestor `/work/acme/api`). Order: r1, r2 (tiers), then Olivia's own by number of conditions: r3 (0), r4 (1), r5 (2).

```text
github  org: add via base -> included                                         (default)
        me when work, path /work/acme/api: add with connection work -> included
linear  org: add via base -> included
        me when harness:codex: remove -> removed                              → excluded
sentry  team Backend when path /work/acme/*: add (enforce) -> enforced
        me: remove -> blocked                                                 → still on
```

Served with `native` tool loading: `github__*` (default connection), `github-work__*` (connection `work`), `sentry__*`. In OpenCode on the same machine r4 does not match, so `linear__*` is served too.

## 4. Tool calls

```mermaid
flowchart TD
  C["tools/call #lt;id#gt;__tool<br/>(or call_tool)"] --> P{"effective tool policy<br/>(strictest of server + tightenings)"}
  P -- block --> X["hidden; refused, logged blocked"]
  P -- allow --> U["forward upstream"]
  P -- ask --> S{"tool granted<br/>for this session?"}
  S -- yes --> U
  S -- no --> E{"harness answers<br/>elicitations?"}
  E -- yes --> Q["elicitation with the arguments"]
  Q -- "approve (once / session)" --> U
  Q -- decline / wrong form --> D["denied"]
  E -- no --> A["pending approval;<br/>the call waits (AGX_HUB_APPROVAL_WAIT),<br/>logging the link to Approvals"]
  Q -- "cancelled (not shown)" --> A
  A -- "user approves in web app (once / session)" --> U
  A -- "user denies" --> D
  A -- "no decision in time / client cancels" --> F["call fails with the link"]
  F -- "user approves later" --> R["one identical retry passes:<br/>same user, machine, server, tool, arguments hash,<br/>within the window; session: any arguments"]
  R --> U
  U --> L["audit log (Tool calls page):<br/>who, machine, server, tool, outcome, duration;<br/>never the arguments"]
  X & D & F --> L
```

Access requests take the same two paths:

```mermaid
flowchart TD
  RA["request_access {resource, reason}"] --> RE{"harness answers<br/>elicitations?"}
  RE -- yes --> RF["form: deny · session · N hours · always"]
  RE -- "no, or form cancelled" --> RW["access request on Approvals;<br/>the call waits for the decision,<br/>then answers a link for the user"]
  RW -- "user decides" --> RF
  RF -- session --> GS["grant kept with the session's context"]
  RF -- "hours / always" --> GR["the same grant + the user's add rule<br/>in the current place (expiring for hours)"]
  GS & GR --> N["ContextChanged → tools/list_changed;<br/>reachable through call_tool meanwhile"]
```

- An `ask` tool is granted once or for the session, never by a rule: rules only tighten, and loosening is the server's own policy.
- Calls forward progress and log messages, are cancelled upstream when the harness cancels (from any replica), and time out after the server's `callTimeoutSeconds` (default 120).
- A call waiting for a decision keeps its request open (the 2025 response stream or the 2026-07-28 POST's SSE response) and tells the client `Waiting for approval: <link>` as a log message, and as progress every 10 seconds when the client sent a progress token, which also keeps the connection busy. Deciding publishes `ApprovalDecided` on the `EventBus`, which wakes the call on whichever replica serves it; the call also reads the approval again every 10 seconds, in case the event was lost. An approved call uses its approval up itself (the Approvals page shows it `approved · done`), so it runs once. `AGX_HUB_APPROVAL_WAIT` (default 5 minutes) bounds the wait: it must stay below the tool-call timeout of the clients in use (Claude Code's `MCP_TOOL_TIMEOUT`, for one), or the client gives up first and the approval waits for a retry.
- An elicitation the client cancelled (rather than declined) is no answer: some clients dismiss forms they do not show. The call falls back to waiting for the web app.
- An approval stores a preview of the arguments, secret-looking values hidden, sealed with the master key.
- Destructive management changes (deleting a resource, bundle or skill; dropping a connection) take the same `ask` path; management calls that change something are logged as `agx hub / <tool>`.
- `hub_apply` runs a batch in one transaction against the **configuration revision** it read; a stale or failing batch applies nothing.

## 5. Skills

```text
skill source (org's, or personal: ownerId)
├── kind git:   repository URL + subpath + policy (pinned | branch | semver) + ref [+ credential]
│               updater worker checks tracking sources and imports what moved
├── kind local: skills live in agx hub; each save is a commit named by a SHA-256 (author, message)
├── lock ─────► the commit whose versions are served
└── imports (every commit, rollback to any)
    └── skill version  (name, commit, manifestHash, origin if a fork)
        └── manifest   path → SHA-256, size, executable ──► blob store (PostgreSQL)
```

- A **skill version** is immutable and addressed by its manifest's hash; files are blobs by SHA-256, shared across versions. The cleanup worker deletes blobs nothing references once older than `AGX_HUB_BLOB_GRACE`.
- A **fork** copies a version of any source's skill into a local source and records its origin; agx hub shows when the origin's served version moves on, and merging upstream is manual in the editor.
- A skill resource names a source and skill name, and optionally a served name. Importing creates one resource per skill (ID = skill name, else `<sourceId>-<name>`); a personal source creates personal resources.
- Served through the MCP Skills extension (`skills/list`, `skills/get`, `skill://<name>/<path>`), the `list_skills` / `get_skill` / `get_skill_file` tools for clients without it, and a short index appended to the server instructions. Server instructions stay within `AGX_HUB_INSTRUCTIONS_BUDGET`; whole parts that do not fit are served as the synthetic `instructions` skill, which a pointer at their end tells the model to read with `get_skill` (`ServerInstructions`).

## 6. Security notes

- **Organization changes go through agx hub.** Better Auth (sign-in, organizations, the OAuth authorization server) answers its routes under `/api/auth`, except every organization and team route: agx hub's API makes those changes through `auth.api` after its own checks, so nobody deletes or leaves the organization and only owners and admins rename it. Organization deletion is also off in Better Auth itself.
- **A removed member keeps nothing.** Removing a member deletes their machines in the organization and revokes every API token and OAuth grant bound to one, so no credential of theirs authenticates again should they be invited back. The cleanup worker catches what a removal interrupted between Better Auth and agx hub left.
- **Master key.** One key from the environment (`AGX_HUB_MASTER_KEY`) seals credentials, OAuth tokens and approval previews with AES-256-GCM, the record's ID as associated data, and a `key_version` in every envelope for later rotation. Instructions are not secrets and stay plain. The API never reads a secret back.
- **Secrets never pass through the agent.** No tool takes a token, header or client secret. `hub_connect` / `hub_add_mcp_server` answer an OAuth sign-in link or a **secret request**: a one-time link (`/secrets/<id>`) bound to the user, server and organization, expiring after 15 minutes, where the user pastes the secret in the browser. Git secrets reach `git` through its environment, never its arguments, and are redacted from errors.
- **Personal vs shared credentials.** Shared credentials (org or team) are managed by owners and admins and used for everyone they apply to; a team's only for its members. A connection is one user's own for one server. A **personal Git credential** is bound to no server and fetches only for its owner's personal sources.
- **Why a personal credential makes a source personal.** What a personal token can read is what its owner may read. A source fetched with it is created personal whatever was asked (`SkillSources.create`), so its skills reach others only when an owner or admin deliberately shares a resource. An organization's source never takes a personal credential: that token's reach would silently become everyone's.
- **Git runs bare.** Members name repositories, so `git` fetches over HTTPS only (`protocol.allow=never`; `AGX_HUB_GIT_PROTOCOLS` adds `http` and `file` for local test servers): no `file://` reads of the host's repositories, no SSH with its keys. It gets none of agx hub's environment (the master key, the auth secret, database and S3 credentials) beyond `PATH`, the CA bundle and proxy settings, and no system or global Git config: an empty temporary `HOME`.
- **Member-named URLs stay off agx hub's network.** Probing a server and OAuth (discovery, registration, tokens, revocation) refuse loopback, private and link-local addresses, by the URL's host and what its name resolves to, on every redirect (`NetworkGuard`); `AGX_HUB_ALLOWED_NETWORKS` lists exceptions, networks and host names, for upstream servers on agx hub's own network, for tests, and for hosts whose fake-IP DNS proxy answers public names in a reserved range; it is a list rather than an off switch so the rest stays refused. Allowing a fake-IP range lets every name through, because the proxy, not agx hub, picks the real destination; allowing names keeps the guard meaningful. Discovery also refuses protected resource metadata naming another resource (RFC 9728 section 3.3).
- **Manage permission** is opt-in per credential (`manage` API token, `agx-hub:manage` OAuth scope), and the management tools check permissions as the user, like the web app.

## 7. Data model

PostgreSQL holds everything (`packages/hub-server/src/migrations`: `0009_Baseline` describes every table as the first nine migrations left it, squashed into one; each later change is a file of its own). Better Auth keeps its own tables (users, sessions, accounts, organizations, members, invitations, teams, passkeys, second factors, the OAuth authorization server's clients, tokens and consents) and migrates them itself before the Effect migrations run (`Auth.migrate`).

- **Naming.** Tables are plural snake_case, columns snake_case (`oauth_access_tokens.reference_id`), Better Auth's included: `Auth` maps its models and fields to these names. Better Auth migrates its tables under these names first, then the Effect migrations run (`Auth.migrate`).
- **Keys.** Most rows have a random ID with a prefix (`mch_`, `rul_`, `crd_`). Resources, bundles and skill sources have the slug people chose, unique in the organization among what is not deleted, and a surrogate `key`; what references one records its `<parent>_key` next to the slug, so a row created again under a deleted one's ID is a different row.
- **`updated_at`.** Every table whose rows change has one, kept by a `BEFORE UPDATE` trigger (`set_updated_at`), not by the statements: Better Auth writes its tables without agx hub's code.
- **No cascades.** Foreign keys are plain references. Nothing disappears because something else did; the code removes children itself, and only the cleanup worker removes rows of the soft-deleted tables.

### Deletion

```mermaid
flowchart LR
  D["delete<br/>(API, management tools,<br/>a member leaving)"] --> S["deleted_at = now()<br/>with what it takes along"]
  S -- "AGX_HUB_DELETED_SECRET_RETENTION (7 days)" --> W["credential: secret wiped"]
  S -- "AGX_HUB_DELETED_RETENTION (30 days)" --> P["cleanup worker:<br/>children first, then the row"]
```

- Resources, bundles, rules, skill sources, teams, machines and upstream credentials are **soft-deleted**: deleting one sets `deleted_at`, and with it what it takes along (a resource its connections and shared credentials; a team its rules and credentials; a machine revokes its API tokens and drops its OAuth grants; a rule left without targets goes too). One change marks everything with the same time, the transaction's, which is what restoring it would look for. Members, invitations, sessions, OAuth tokens and the append-only tables (audit log, approvals, imports, versions) are deleted for good as before.
- **Reads go through `Live`** (`packages/hub-server/src/Live.ts`): one subquery per table that leaves out deleted rows and the rows hanging off a deleted one: a rule target or bundle item naming a deleted resource or bundle, a deleted team's members, rules and credentials, a deleted machine's tokens and grant settings. What serves, lists, explains, authenticates or resolves a reference reads those, never the tables, which `LiveReads.test.ts` checks; so a deleted machine's credentials stop authenticating and a deleted team's rules stop applying even before anything else is cleaned up. Updates say `deleted_at IS NULL`.
- Editing a rule or bundle keeps its targets and items naming a deleted resource or bundle, so a restore would find them as they were.
- The **cleanup worker** wipes a deleted credential's secret (`sealed`, `oauth_state`) after `AGX_HUB_DELETED_SECRET_RETENTION`, and removes rows deleted longer than `AGX_HUB_DELETED_RETENTION` ago, each after what references it (targets and items, tokens, grant settings and approvals, credentials and their sign-ins, server secrets and registrations, imports and versions, team memberships); a skill source using a removed credential keeps none. There is no restore in the web app yet; until the retention passes, undoing a deletion is clearing `deleted_at` on the rows it marked, as long as nothing took its ID since. A machine comes back without its credentials, which were revoked.
