# Glossary

**Harness**: A coding-agent client (Claude Code, Codex, OpenCode, …) that connects to agx hub's MCP endpoint.

**Harness name**: Which harness a session comes from: `claude-code`, `codex`, `opencode`, `pi`, `acp`, `cursor`, or another agent's own name as a slug. Taken from the `X-Agx-Harness` header a launcher sends, as sent, else the MCP `clientInfo.name` the harness sends, else its OAuth client's registered name, both normalized; all trusted as sent. Kept with the session's context, which carries it as the signal `harness:<name>`.

**Harness definition**: The harness a launcher such as agx started, under the name its configuration gives it (`codex-lb`, a `codex` harness behind a load balancer). Sent in `X-Agx-Harness-Definition`; the context carries it as the signal `harness-def:<definition>`, so a rule can tell `codex-lb` from plain `codex`.

**Client**: Where a user runs harnesses: a laptop, a CI job, an agent host. It has a name, a **slug** made from the name when it is created (`Work Laptop` is `work-laptop`) and kept through renames, its own context signals (`work`, `server`), a tool loading and the manage permission. Every client credential belongs to one, and acts in the organization the client was created in. It gives a context the signals `client:<slug>` and its own, so rules match one client or a group of them. Deleting it revokes its client credentials and drops its signal from its user's rules.

**Client credential**: What a harness authenticates to `/mcp` with, which belongs to a client: an API token (`agxh_…`, made on the Clients page) or an OAuth grant (a harness signed in on the consent page, which picks or creates the client). It carries no settings of its own; the client's apply.

**Session**: One harness run talking to agx hub's `/mcp`: a client credential, plus the launch when its launcher names one. Its kept state is its context; a `session` grant lasts for it. The endpoint keeps no MCP session; this is agx hub's.

**Launch**: One run of a harness by a launcher such as agx, named by the launcher's launch ID in `X-Agx-Launch`. Several launches sharing a client credential each keep a context of their own.

**Tool loading**: How a client's sessions get upstream tools: `native` (listed as `<serverId>__<tool>`, the default) or `search` (only `hub_search_tools` and `hub_call_tool`). Set per client, not per server.

**Session context**: What a session is working on: a path on its client (with its Git remote, when known), or a Git remote, and its context signals. Trusted; a launcher such as agx sends the context of the launch in `X-Agx-*` request headers, the agent changes it with `hub_set_context`, which wins. Kept per session, with the session's grants.

**Named context**: A reusable named place (org-wide or personal) defined as an OR of match clauses (each clause an AND of path globs, Git remote globs, and signals). Rules can reference a named context instead of repeating paths/remotes, and optionally refine it with inline conditions.

**Context signal**: A token on a session's context, which rules' signal conditions match. Three sources: the harness's (`harness:<name>`, `harness-def:<definition>`), the client's (`client:<slug>` and the client's own signals: `ci`, `env:work`) and the request's (**request signals**). The keys `harness:`, `harness-def:` and `client:` are agx hub's alone: such signals on a client or a request are dropped, so no session passes for another client or harness. Distinct from resource **labels**: labels classify resources, signals describe where a session runs.

**Request signals**: Context signals a session sends itself: in the `X-Agx-Signals` header (or legacy `X-Agx-Tags`), with `hub_set_context` (kept for the session) or in a request's `_meta["agx-hub/signals"]` (or legacy `_meta["agx-hub/tags"]`) for that request: `project:foo`.

**Organization**: The people one agx hub serves, a person or a small team; one per hub, created with the first owner. Nobody creates, deletes or leaves it; owners and admins rename it on the Settings page. Everything agx hub stores is scoped to it.

**Role**: What a member may do: `owner`, `admin` or `member`. Owners and admins change the organization's configuration and its members; admins cannot invite, change or remove owners, and the organization keeps at least one owner. Every member approves their own agents' calls.

**Resource**: An MCP server, skill, instructions, prompt or system prompt edit (kind `mcp_server`, `skill`, `instructions`, `prompt`, `system_prompt`) defined in agx hub: the organization's, or a member's personal one that only they get until an owner or admin shares it.

**System prompt edit**: A resource (kind `system_prompt`) that appends to, prepends to, replaces or patches the system prompt an agx launcher gives a harness: the harness's default prompt (target `base`) or what a host application adds (`host`). Selected by rules like any resource, but served only to agx launchers (`X-Agx-System-Prompts: 1`) as `agx-hub://system-prompts`, never as server instructions. A patch's operations match text literally; one that finds nothing is a miss (`on_miss`: `warn` or `skip`).
_Avoid_: System prompt (for the resource), prompt override

**Captured default prompt**: The default system prompt of one harness version with one model, as an agx launcher captured it without machine-specific sections and pushed it with `hub_put_system_prompt`. One per harness, version and model in an organization, the latest push winning; the web app previews system prompt edits against it.

**Upstream server**: An external MCP server agx hub connects to on a user's or team's behalf.
_Avoid_: Backend, provider

**Proxied URI**: The URI agx hub serves an upstream resource under: `agx-hub+<serverId>:<upstream URI>`.

**Event**: A change one replica announces to every replica (over PostgreSQL `LISTEN`/`NOTIFY`), so the sessions it concerns are told to list again.

**Connection**: A user's personal sign-in to one upstream MCP server, made with one of the personal auth methods it allows, under a short name unique per user and server (`default`, `work`, `client-x`). A user with several accounts on one server keeps a connection for each; the first is `default`. A rule that turns a server on may name a connection; without one, `default` is used. Shared credentials are no connections and ignore the name.

**Credential**: A stored secret agx hub reaches upstream with that is not a connection: a token, headers or an OAuth sign-in shared by the organization or a team, or a member's own Git credential.

**Personal Git credential**: A member's own token or headers, bound to no server, that only their personal skill sources fetch with.

**Auth method**: One way agx hub may authenticate to an upstream server: none, an OAuth configuration, a personal token or headers, or a shared credential. A server allows several.

**Tool policy**: What agx hub does with a call to an upstream tool: `allow`, `ask` (the user approves first) or `block` (the tool is hidden). Set on the server (its definition) as a default, optional MCP annotation class policies (`readOnly`, `write`, `destructive`), and per-tool or wildcard pattern overrides, with one-click presets (`allow_all`, `safe`, `read_only`, `ask_all`). Rules may only tighten it (`block` > `ask` > `allow`), so a `block` on the server always holds, and loosening means changing the server.

**Tightening**: A stricter tool policy a rule sets for specific MCP servers (`<serverId>`), labeled servers (`label:<label>`), or all MCP servers (`*`), even in standalone policy-only rules: a floor, optional annotation overrides, and `ask` or `block` per tool name or **tool pattern** (`delete_*`, `*_write`, `*`). Within one policy, exact tool name wins over longest pattern (stricter on tie), then annotation (`destructive` > `readOnly` > `write`), then default. Any number apply at once, whatever later rules turn on or off.

**On request**: The third effect a rule has on its targets, besides on and off (its `offer` list, action `request`). The harness sees the resource exists and what it is for (in the server instructions), but none of its tools or content, until the user grants it. It follows the same precedence as on and off; an enforced resource stays on.

**Approval**: A user's decision on an `ask` call, a destructive management change or an access request, made in the web app when the harness cannot ask itself. An approved call lets the same call (same user, client, server, tool and arguments) through once, shortly after, or the tool for the session.

**Access request**: A session asking the user, through `hub_request_access` with a reason, to turn on a resource that is on request for it: inline as a form elicitation when the harness answers one, else on the Approvals page, with a link for the agent to pass on.

**Grant**: What the user allows: `once` (an `ask` call), `session` (an `ask` tool, or a resource on request, for the rest of the session; kept with its context, no rule), `hours` (a rule of theirs turning the resource on in the current place, until its expiry) or `always` (the same rule for good). Rules never loosen, so an `ask` tool is granted once or for the session only. The current place is where My setup's switch would act: the project (path or remote), else the client.

**Expiry**: When a rule stops applying (`expires_at`, set by an `hours` grant). Part of what a rule is, so a time-limited grant never makes a lasting batch expire; an expired rule is left out of selections and lists, and the cleanup worker deletes it.

**Manage permission**: What lets a client's sessions change agx hub through the management tools: the client's `manage` setting (Clients page). Without it a session only uses what it is served.

**Management tools**: The `hub_*` tools of `/mcp` that change configuration as the session's user, with the web app's permission checks: `hub_list`, `hub_get`, `hub_apply`, `hub_explain`, `hub_connect`, `hub_add_mcp_server`, `hub_import_skills`, `hub_edit_skill`.

**Configuration revision**: A per-organization counter every write to resources, bundles and rules bumps; `hub_apply` refuses a batch made against an older one.

**Secret request**: A one-time link for a user to paste a token or headers for their connection in agx hub, so the secret never passes through their agent. Bound to the user and server; expires.

**Label**: A classifier on resources, given by people or automatically by agx hub (`host:`, `repo:`, `source:`). Lists filter by it; a rule, bundle, or tightening naming a label reaches every resource with it, including ones labeled later.

**Bundle**: A named selection of resources, which may include other bundles and labels. Organization bundles are shared; personal bundles (`ownerId`) are private to one user and may include their personal resources.
_Avoid_: Preset, profile

**Rule**: A named, toggleable, prioritized configuration object (`name`, `description`, `enabled`, `priority`, `kind`) that turns targets (resources, bundles, labels) on, offers them on request, turns them off, and/or tightens MCP tool policies when its optional named context and inline conditions hold. Any number of named rules may coexist at the same scope. Quick toggles and access grants write to `quick`/`grant` rules so curated `manual` rules are preserved.
_Avoid_: Scope rule, level

**Owner**: Whom a rule belongs to, and so its tier: the organization, a team, or one person ("me"); stored as `org`, `team`, `user`. Org rules apply first, then team rules (by name, then ID), then a person's own.

**Target**: One thing in a rule's list (`on`, `offer`, `off`): a resource (an MCP server with a connection, optionally), a bundle or a resource label.

**Condition**: When a rule applies: an optional **named context** (OR of clauses) plus optional inline `signals` (context signals), `path` (globs over the context's path and its ancestors) or `gitRemote` (globs over `host/owner/repo`). Signals group by key, the part before the first `:`; each group, and every other condition, must hold, and any value of one may match; none means global. Within one owner tier, strict domination (higher `priority`, more conditions, or deeper path/remote on identical dimensions) decides precedence; orthogonal or equal-scope rules resolve as `off` > `offer` > `on`.

**Cascade mode**: How what an organization's or team's rule turns on reaches members: `enforce`, `default` or `optional`. A person's own rules, and what a rule offers or turns off, count as `default`.

**Selection**: The resources a session gets for its context, with the provenance of each. An MCP server in it lists the connections it is used with; on with two, each is served under its own tool namespace (`<serverId>__<tool>` for the first, `<serverId>-<connection>__<tool>` for the other).

**Skill source**: Where skill versions come from: a Git repository, path and update policy, or a local source. The organization's, or a member's personal one, which like a personal resource only they (and owners and admins) see and change; its skill resources are created personal, so only they get them until an owner or admin shares one.

**Personal source**: A skill source a member made for themselves: a local source of their own, or a repository fetched with their personal Git credential, which makes a source personal whatever was asked.
What a personal credential reads is what its owner may read, so a source fetched with it starts as theirs: its skills reach others only when an owner or admin shares a resource, a deliberate step, and from then on whoever gets it gets that content. Warning-and-allow on an organization's source was rejected: a token's reach would silently become everyone's. Shared credentials stay the managers' to use; an organization's source never takes a personal one.

**Local source**: A skill source kept in agx hub, whose skills are created, forked and edited there; each save is a new skill version.

**Fork**: A skill copied from a version of any source's skill into a local source. It records its origin and fork point, the upstream version it last matched, to tell when upstream moved on.

**Skill version**: One imported, immutable tree of a skill's files, addressed by the hash of its manifest.

**Blob store**: The deployment's storage for file contents by SHA-256, in PostgreSQL.

**Audit event**: One call through `/mcp` in the audit log (Tool calls page): who, which client (by ID, with its name at the time), harness, harness definition, agent name and version, launch, server, tool, outcome and duration; never the arguments.

**Root secret**: `AGX_HUB_SECRET`, the deployment's one secret, from which agx hub derives every key it uses with HKDF-SHA-256, one per purpose.

**Master key**: The key derived from the root secret for the purpose `encryption`, which seals credentials, connections and other secrets at rest (AES-256-GCM).
