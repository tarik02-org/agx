# Design

How agx hub is put together, for someone new to it. Terms in **bold** are defined in [GLOSSARY.md](GLOSSARY.md); what to build is in [docs/REQUIREMENTS.md](REQUIREMENTS.md); how to run and use it starts at [README.md](README.md).

## 1. The big picture

```mermaid
flowchart LR
  subgraph clients["Clients"]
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
- A **harness** connects to one endpoint, `/mcp`, with a **client credential** (an API token or an OAuth grant) of a **client**. agx hub computes what that **session** gets (its **selection**) and serves it: upstream tools, prompts and resources under namespaced names, skills, the selected instructions as server instructions, agx hub's own `hub_*` tools and its prompts.
- The endpoint keeps no MCP session. A session's **context** is stored in PostgreSQL (`mcp_contexts`), keyed by its user, client and credential (the API token, or the OAuth client of the grant) and the **launch** its launcher names in `X-Agx-Launch`, if any, so any replica can answer any request.
- Replicas share one database. Changes travel as **events** (`NOTIFY` on `agx_hub_events`, also logged in `bus_events` so a replica that reconnects replays what it missed), and every replica tells its harnesses `list_changed`.
- The web app (TanStack Start SPA) and the public API share one `HttpApi` contract (`packages/hub-domain/src/HubApi.ts`), under `/api`, grouped by what they act on: `/clients` (with their `api-tokens` and `oauth-grants`), `/organization`, `/invitations`, `/resources` (with a server's `connections`, `tools` and `client-secret`), `/credentials`, `/contexts`, `/rules`, `/bundles`, `/teams`, `/approvals`, `/audit-events`, `/skill-sources`. PATCH changes the fields it is given; PUT writes a whole value. A session whose client has **manage permission** also gets the **management tools**, which make the same changes the web app makes. In single-user workspaces, the web app automatically hides multi-user navigation until a teammate is invited or a team is created (or opted into in Settings).

## 2. Three layers per resource

Every **resource** goes through three layers: what it is, how agx hub reaches it, and who gets it where.

| Layer         | Question                   | Lives in                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definition    | What is it?                | `Resource`: ID, kind (`mcp_server`, `skill`, `instructions`, `prompt`, `system_prompt`), the organization's or personal (`ownerId`; a `draft` goes to nobody), **labels** (people's plus agx hub's `host:`, `repo:`, `source:`), an MCP server's **tool policy** (default, MCP **annotations**, and per-tool/pattern overrides): the only place it is loosened, and its `block` is final |
| Configuration | How does agx hub reach it? | An MCP server's **auth methods**; each user's **connections** (which account, nothing about access); shared **credentials** of the org or a team. A skill's **skill source**, its update policy and the credential it is fetched with                                                                                                                                                    |
| Inclusion     | Who gets it, and where?    | **Named contexts** (OR of match clauses), **named rules** (name, description, enabled, priority, kind, owner, optional context + inline conditions, mode, expiry, target lists `on` / `offer` / `off`, **tightenings**), **bundles** (org or personal), labels as targets, **cascade modes**; per session, **grants**                                                                    |

```mermaid
erDiagram
  ORGANIZATION ||--o{ TEAM : has
  ORGANIZATION ||--o{ RESOURCE : defines
  ORGANIZATION ||--o{ BUNDLE : defines
  TEAM }o--o{ USER : members
  USER ||--o{ CLIENT : owns
  CLIENT ||--o{ CLIENT_CREDENTIAL : "API token / OAuth grant"
  CLIENT_CREDENTIAL ||--o{ CONTEXT : "one per session (launch)"
  CONTEXT ||--|| SELECTION : "resolved into"
  RESOURCE }o--o{ LABEL : labeled
  USER ||--o{ CONNECTION : "signs in"
  RESOURCE ||--o{ CONNECTION : "MCP server: per user, by name"
  RESOURCE }o--o{ CREDENTIAL : "auth method Shared (org / team)"
  RESOURCE }o--o| SKILL_SOURCE : "Skill: source + skill name"
  SKILL_SOURCE }o--o| CREDENTIAL : "private repo (shared or personal Git)"
  NAMED_CONTEXT ||--o{ RULE : "optional context"
  RULE }o--|| OWNER : "org / team / me"
  RULE ||--o{ TARGET : "batch: on / offer / off"
  TARGET }o--o| RESOURCE : "resource (+ connection)"
  TARGET }o--o| BUNDLE : bundle
  TARGET }o--o| LABEL : label
  BUNDLE ||--o{ TARGET : "items (nest)"
  SELECTION }o--o{ RULE : "provenance steps"
```

- **Definition.** A member's own resource is personal: only they get it until an owner or admin shares it with a team or everyone, which makes it the organization's and adds it with a cascade mode (`ShareResource`). The tool policy is `{ default, annotations?: { readOnly?, write?, destructive? }, tools: { <pattern>: policy } }`, with one-click presets (`allow_all`, `safe`, `read_only`, `ask_all`).
- **Configuration.** An MCP server lists one or more auth methods: `None`, `OAuth` (several, by key), `Bearer`, `Headers`, `Shared` (names a credential). A call uses the user's own connection first, else the first shared credential that applies to them (a team's only for its members), else none if `None` is allowed; otherwise the user is asked to connect. A non-`default` connection named by a rule must be the user's own; no shared credential stands in.
- **Inclusion.** Rules are first-class named objects (`name`, `description`, `enabled`, `priority`, `kind: "manual" | "quick" | "grant"`) with no uniqueness constraint on scope: an owner may have any number of named rules targeting the same **named context** or conditions (for example, separating coding tools from communication tools globally). Each rule optionally references a **named context** (an OR of match clauses) plus optional inline `when` refinement, and carries three lists of targets (`on`, `offer`, `off`, each target in at most one) plus optional **tightenings**. Quick toggles, sharing, management `enable`/`disable`, and access grants write through `POST /api/rules/state` (`Configuration.setState`) into `quick` or `grant` rules so curated `manual` rules' names and descriptions are never overwritten. A target is a resource (an MCP server optionally with a connection), a bundle (org or personal, expanded recursively) or a label (every resource with it at resolve time, including ones labeled later). A rule may tighten tool policies even standalone (with no `on`/`offer`/`off` targets), keyed by `<serverId>`, `label:<label>`, or `*` (all MCP servers). Within one policy, precedence is: exact tool name → longest wildcard pattern (most literal characters; stricter on tie) → MCP annotation (`destructive` > `readOnly` > `write`) → `default`; across policies, a call gets the strictest of the server's own policy and every applying tightening (`block` > `ask` > `allow`).

## 3. Computing a selection

```mermaid
flowchart TD
  A["Request on /mcp"] --> B["Session context: hub_set_context's, else the X-Agx-* headers'<br/>path on the client (+ its Git remote) | Git remote | none"]
  A --> C["Context signals:<br/>harness: harness:#lt;name#gt; (X-Agx-Harness, else clientInfo) · harness-def:#lt;definition#gt;<br/>· client: client:#lt;slug#gt; + the client's signals<br/>· request: X-Agx-Signals (or X-Agx-Tags), hub_set_context, _meta agx-hub/signals"]
  B & C --> D["Matching enabled rules:<br/>optional Named Context (any clause matches) AND inline when:<br/>every signal group (by key) has a hit,<br/>any path glob matches path or an ancestor,<br/>any remote glob matches host/owner/repo"]
  D --> E["Precedence per owner tier (org → teams by name → me):<br/>strict domination DAG (higher priority, more conditions, or deeper path/remote on same dimensions)<br/>→ among undominated/orthogonal rules: on → offer → off (off wins)"]
  E --> F["Apply per tier, recording provenance:<br/>add (default / enforce / optional) · request · remove<br/>request or remove of an enforced one → blocked"]
  F --> F2["Session grants turn what ended on request on;<br/>policy per tool = strictest of server + every applying rule tightening (id / label:* / *)"]
  F2 --> G["Selection: selected + requestable + excluded,<br/>each with its steps (provenance), issues"]
  G --> H["Served"]
  H --> H1["MCP servers: tools #lt;id#gt;__tool or hub_search_tools/hub_call_tool,<br/>second connection as #lt;id#gt;-#lt;connection#gt;__tool"]
  H --> H2["Skills: by served name,<br/>name conflicts keep the more specific"]
  H --> H3["Instructions: by order (default 500), then ID;<br/>past the budget, the instructions skill"]
  H --> H4["Prompts: by resource ID"]
  H --> H6["System prompt edits: only to agx launchers (X-Agx-System-Prompts: 1),<br/>as agx-hub://system-prompts"]
  H --> H5["On request: named in the server instructions,<br/>hub_request_access; hub_search_tools/hub_call_tool even for native"]
```

A rule's conditions are an optional **named context** (OR of match clauses) combined with optional inline `when` conditions: `signals` (context signals), `path` (globs matched against the context's path and its ancestors) and `gitRemote` (globs over `host/owner/repo`; a path context matches them with the remote of its repository, when the harness sent one). Signals group by their key, the part before the first `:`; signals without a key form one group. A group holds when the context has any of its signals, and every group must hold, so `[harness:codex, harness:opencode, work]` means "from Codex or OpenCode, on a client with signal work". Any path or remote pattern may match. A rule without a context or conditions applies globally.

Owner tiers apply in order: `org` → `team` (by name, then ID) → `user`. Disabled rules (`enabled: false`) and expired rules are skipped. Within one owner tier, rule B strictly dominates rule A when: (1) `B.priority > A.priority`, or (2) `B.priority === A.priority` and `B.conditionCount > A.conditionCount`, or (3) identical priority and identical matched condition dimensions (`signalKeys`, `hasPath`, `hasRemote`) with a strictly deeper path/remote pattern. When neither rule dominates the other (same scope or orthogonal dimensions, such as a path rule vs a harness signal rule), both are maximal and resolve in action phase order: **`on` → `offer` → `off`** (`off` beats `offer` beats `on`, regardless of creation order), with `priority` available as an explicit escape hatch. The cascade mode counts only on what org and team rules turn on; `enforce` remains immune to later `off`/`offer`. Each step records the rule's ID, name, description, context, owner, matched conditions, bundles and label, connection, and outcome (`included`, `enforced`, `offered`, `removed`, `blocked`).

Quick switches add a resource to, or take it out of, a `quick` rule without modifying curated `manual` rules. A rule names a client by its slug (`client:work-laptop`), which renaming the client keeps, so no rule changes; deleting the client drops its signal from its owner's rules, and deletes rules whose client group held only it.

What is served then depends on the client's **tool loading** (`native` or `search`), on the policy (`block`ed tools are hidden), and on each upstream server being reachable (`hub_get_context` reports failing servers and ones waiting for the user to connect).

### Worked example

Olivia runs Codex on her client `Work Laptop` (signals: `work`) in `/work/acme/api`. Context signals: `client:work-laptop`, `harness:codex`, `work`. She is in team Backend.

| #   | Name         | Owner        | Conditions                            | List (mode)  | Targets                            |
| --- | ------------ | ------------ | ------------------------------------- | ------------ | ---------------------------------- |
| r1  | Org baseline | org          | none                                  | on (default) | bundle `base` = `github`, `linear` |
| r2  | Acme errors  | team Backend | path `/work/acme/*`                   | on (enforce) | `sentry`                           |
| r3  | Mute sentry  | me           | none                                  | off          | `sentry`                           |
| r4  | Codex lean   | me           | signals `harness:codex`               | off          | `linear`                           |
| r5  | Acme GitHub  | me           | signals `work`, path `/work/acme/api` | on           | `github` with connection `work`    |

All five match (`/work/acme/*` matches the ancestor `/work/acme/api`). Tiers run org (r1), then team Backend (r2), then Olivia's rules (r3 has 0 conditions, r4 has 1, r5 has 2).

```text
github  "Org baseline" (org): add via base -> included                                         (default)
        "Acme GitHub" (me when work, path /work/acme/api): add with connection work -> included
linear  "Org baseline" (org): add via base -> included
        "Codex lean" (me when harness:codex): remove -> removed                                → excluded
sentry  "Acme errors" (team Backend when path /work/acme/*): add (enforce) -> enforced
        "Mute sentry" (me): remove -> blocked                                                  → still on
```

Served with `native` tool loading: `github__*` (default connection), `github-work__*` (connection `work`), `sentry__*`. In OpenCode on the same client r4 does not match, so `linear__*` is served too.

## 4. Tool calls

```mermaid
flowchart TD
  C["tools/call #lt;id#gt;__tool<br/>(or hub_call_tool)"] --> P{"effective tool policy<br/>(strictest of server + tightenings)"}
  P -- block --> X["hidden; refused, logged blocked"]
  P -- allow --> U["forward upstream"]
  P -- ask --> S{"tool granted<br/>for this session?"}
  S -- yes --> U
  S -- no --> E{"harness answers<br/>elicitations?"}
  E -- yes --> Q["elicitation with the arguments"]
  Q -- "approve (once / session)" --> U
  Q -- decline / wrong form --> D["denied"]
  E -- no --> A["pending approval;<br/>the call waits (AGX_HUB_BACKGROUND_AFTER),<br/>logging the link to Approvals"]
  Q -- "cancelled (not shown)" --> A
  A -- "user approves in web app (once / session)" --> U
  A -- "user denies" --> D
  A -- "no decision in time / harness cancels" --> F["call fails with the link"]
  F -- "user approves later" --> R["one identical retry passes:<br/>same user, client, server, tool, arguments hash,<br/>within the window; session: any arguments"]
  R --> U
  U --> L["audit log (Tool calls page):<br/>who, client, harness, launch, server, tool,<br/>outcome, duration;<br/>never the arguments"]
  X & D & F --> L
```

Access requests take the same two paths:

```mermaid
flowchart TD
  RA["hub_request_access {resource, reason}"] --> RE{"harness answers<br/>elicitations?"}
  RE -- yes --> RF["form: deny · session · N hours · always"]
  RE -- "no, or form cancelled" --> RW["access request on Approvals;<br/>the call waits for the decision,<br/>then answers a link for the user"]
  RW -- "user decides" --> RF
  RF -- session --> GS["grant kept with the session's context"]
  RF -- "hours / always" --> GR["the same grant + the user's add rule<br/>in the current place (expiring for hours)"]
  GS & GR --> N["ContextChanged → tools/list_changed;<br/>reachable through hub_call_tool meanwhile"]
```

- An `ask` tool is granted once or for the session, never by a rule: rules only tighten, and loosening is the server's own policy.
- Calls forward progress and log messages, are cancelled upstream when the harness cancels (from any replica), and time out after the server's `callTimeoutSeconds` (default 120).
- A call waiting for a decision keeps its request open (the 2025 response stream or the 2026-07-28 POST's SSE response) and tells the harness `Waiting for approval: <link>` as a log message, and as progress every 10 seconds when the harness sent a progress token, which also keeps the request busy. Deciding publishes `ApprovalDecided` on the `EventBus`, which wakes the call on whichever replica serves it; the call also reads the approval again every 10 seconds, in case the event was lost. `AGX_HUB_BACKGROUND_AFTER` (default 45 seconds) bounds the inline wait (for both approval waits and long-running tool executions): once elapsed, the call detaches into a durable background call (`background_calls`) and returns `{ status: "running" | "pending_approval", call_id, server, tool, next }` so proxies and clients never time out. When a `pending_approval` call is approved later (even after a hub restart), `BackgroundCallWorker` consumes the approval, executes it with the user's connection at that time, stores the outcome, publishes `CallSettled`, and delivers any registered HTTPS webhooks (`hub_call_watch`).
- An elicitation the harness cancelled (rather than declined) is no answer: some harnesses dismiss forms they do not show. The call falls back to waiting for the web app.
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
- Served through the MCP Skills extension (`skills/list`, `skills/get`, `skill://<name>/<path>`), the `hub_list_skills` / `hub_get_skill` / `hub_get_skill_file` tools for harnesses without it, and a short index appended to the server instructions. Server instructions stay within `AGX_HUB_INSTRUCTIONS_BUDGET`; whole parts that do not fit are served as the synthetic `instructions` skill, which a pointer at their end tells the model to read with `hub_get_skill` (`ServerInstructions`).

## 6. Security notes

- **Organization changes go through agx hub.** Better Auth (sign-in, organizations, the OAuth authorization server) answers its routes under `/api/auth`, except every organization and team route: agx hub's API makes those changes through `auth.api` after its own checks, so nobody deletes or leaves the organization and only owners and admins rename it. Organization deletion is also off in Better Auth itself.
- **A removed member keeps nothing.** Removing a member deletes their clients in the organization, and with them every API token and OAuth grant of one, so no client credential of theirs authenticates again should they be invited back. The cleanup worker catches what a removal interrupted between Better Auth and agx hub left.
- **One root secret.** The environment holds one secret, `AGX_HUB_SECRET` (`RootSecret`). agx hub derives every key from it with HKDF-SHA-256 (salt `agx-hub`, info `agx-hub:<purpose>`), so a key of one purpose tells nothing of another's and a new purpose needs no new setting: `encryption` is the **master key**, `better-auth` Better Auth's secret (sessions, OAuth state, second factors). Changing the secret ends every session and leaves what was sealed unreadable.
- **Master key.** It seals credentials, connections, OAuth tokens and approval previews with AES-256-GCM, the record's ID as associated data, and a `key_version` in every envelope for later rotation. Instructions are not secrets and stay plain. The API never reads a secret back.
- **Secrets never pass through the agent.** No tool takes a token, header or client secret. `hub_connect` / `hub_add_mcp_server` answer an OAuth sign-in link or a **secret request**: a one-time link (`/secrets/<id>`) bound to the user, server and organization, expiring after 15 minutes, where the user pastes the secret in the browser. Git secrets reach `git` through its environment, never its arguments, and are redacted from errors.
- **Personal vs shared credentials.** Shared credentials (org or team) are managed by owners and admins and used for everyone they apply to; a team's only for its members. A connection is one user's own for one server. A **personal Git credential** is bound to no server and fetches only for its owner's personal sources.
- **Why a personal credential makes a source personal.** What a personal token can read is what its owner may read. A source fetched with it is created personal whatever was asked (`SkillSources.create`), so its skills reach others only when an owner or admin deliberately shares a resource. An organization's source never takes a personal credential: that token's reach would silently become everyone's.
- **Git runs bare.** Members name repositories, so `git` fetches over HTTPS only (`protocol.allow=never`; `AGX_HUB_GIT_PROTOCOLS` adds `http` and `file` for local test servers): no `file://` reads of the host's repositories, no SSH with its keys. It gets none of agx hub's environment (the root secret, database credentials) beyond `PATH`, the CA bundle and proxy settings, and no system or global Git config: an empty temporary `HOME`.
- **Member-named URLs stay off agx hub's network.** Probing a server and OAuth (discovery, registration, tokens, revocation) refuse loopback, private and link-local addresses, by the URL's host and what its name resolves to, on every redirect (`NetworkGuard`); `AGX_HUB_ALLOWED_NETWORKS` lists exceptions, networks and host names, for upstream servers on agx hub's own network, for tests, and for hosts whose fake-IP DNS proxy answers public names in a reserved range; it is a list rather than an off switch so the rest stays refused. Allowing a fake-IP range lets every name through, because the proxy, not agx hub, picks the real destination; allowing names keeps the guard meaningful. Discovery also refuses protected resource metadata naming another resource (RFC 9728 section 3.3).
- **Manage permission** is opt-in per client (its `manage` setting), whichever credential its harness uses, and the management tools check permissions as the user, like the web app.

## 7. Data model

PostgreSQL holds everything (`packages/hub-server/src/migrations`: `0001_Baseline`, migration 1, describes every table; each later change is a file of its own). Better Auth keeps its own tables (users, sessions, accounts, organizations, members, invitations, teams, passkeys, second factors, the OAuth authorization server's clients, tokens and consents) and migrates them itself before the Effect migrations run (`AuthLive.migrate`).

- **Naming.** Tables are plural snake_case, columns snake_case (`oauth_access_tokens.reference_id`), Better Auth's included: `Auth` maps its models and fields to these names.
- **Keys.** Most rows have a generated ID: a four-character prefix naming what it is for (`apv_`, `cal_`, `cli_`, `crd_`, `ctx_`, `ofl_`, `rul_`, `sec_`, `spc_`, `tok_`, `upl_`, `wch_`) and 16 random bytes in base64url. Contexts are found by their real columns (user, client, credential kind, API token or OAuth client, launch), not by a key string.
- **Values.** Enum values stored or sent are lowercase (`mcp_server`, `org`, `api_token`); a tagged union in the API keeps its PascalCase `_tag`, a type's name rather than a value. Resources, bundles and skill sources have the slug people chose, unique in the organization; what references one names it by `(organization_id, <parent>_id)`.
- **`updated_at`.** Every table whose rows change has one, kept by a `BEFORE UPDATE` trigger (`set_updated_at`), not by the statements: Better Auth writes its tables without agx hub's code.

### Deletion

Deleting a row deletes it; there is no restore. Foreign keys cascade to what cannot stand without its parent: a rule's targets and a bundle's items naming a deleted resource or bundle, a resource's connections, server secrets and approvals, a client's API tokens, contexts and approvals, a team's rules and shared credentials, a skill source's imports and versions. Named contexts referenced by rules cannot be deleted until those rules are reassigned or removed (`ON DELETE RESTRICT`). A skill source whose credential is deleted keeps none. A rule left without targets and without tightenings goes in the same change (`RuleStore.deleteEmptyIn`). Deleting a client also deletes the OAuth grants recorded for it in Better Auth's tables, so its client credentials stop authenticating at once, and drops its `client:` signal from its user's rules.

The audit log (`audit_events`) is the one table that outlives what it names: it keeps the IDs of clients and resources without a foreign key, and the client's name at the time.
