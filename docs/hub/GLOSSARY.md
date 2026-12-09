# Glossary

**Harness**: A coding-agent client (Claude Code, Codex, OpenCode, …) that connects to agx hub's MCP endpoint.

**Harness name**: Which harness a session comes from: `claude-code`, `codex`, `opencode`, `pi`, `acp`, `cursor`, or another agent's own name as a slug. Taken from the `X-Agx-Harness` header a launcher sends, as sent, else the MCP `clientInfo.name` the harness sends, else its OAuth client's registered name, both normalized; all trusted as sent. Kept with the session's context, which carries it as the tag `harness:<name>`.

**Harness definition**: The harness a launcher such as agx started, under the name its configuration gives it (`codex-lb`, a `codex` harness behind a load balancer). Sent in `X-Agx-Harness-Definition`; the context carries it as the tag `harness-def:<definition>`, so a rule can tell `codex-lb` from plain `codex`.

**Client**: Where a user runs harnesses: a laptop, a CI job, an agent host. It has a name, a **slug** made from the name when it is created (`Work Laptop` is `work-laptop`) and kept through renames, its own context tags (`work`, `server`), a tool loading and the manage permission. Every client credential belongs to one, and acts in the organization the client was created in. It gives a context the tags `client:<slug>` and its own, so rules match one client or a group of them. Deleting it revokes its client credentials and drops its tag from its user's rules.

**Client credential**: What a harness authenticates to `/mcp` with, which belongs to a client: an API token (`agxh_…`, made on the Clients page) or an OAuth grant (a harness signed in on the consent page, which picks or creates the client). It carries no settings of its own; the client's apply.

**Session**: One harness run talking to agx hub's `/mcp`: a client credential, plus the launch when its launcher names one. Its kept state is its context; a `session` grant lasts for it. The endpoint keeps no MCP session; this is agx hub's.

**Launch**: One run of a harness by a launcher such as agx, named by the launcher's launch ID in `X-Agx-Launch`. Several launches sharing a client credential each keep a context of their own.

**Tool loading**: How a client's sessions get upstream tools: `native` (listed as `<serverId>__<tool>`, the default) or `search` (only `hub_search_tools` and `hub_call_tool`). Set per client, not per server.

**Context**: What a session is working on: a path on its client (with its Git remote, when known), or a Git remote, and its context tags. Trusted; a launcher such as agx sends the context of the launch in `X-Agx-*` request headers, the agent changes it with `hub_set_context`, which wins. Kept per session, with the session's grants.

**Context tag**: A label on a session's context, which rules' tag conditions match. Three sources: the harness's (`harness:<name>`, `harness-def:<definition>`), the client's (`client:<slug>` and the client's own tags: `ci`, `env:work`) and the request's (**request tags**). The keys `harness:`, `harness-def:` and `client:` are agx hub's alone: such tags on a client or a request are dropped, so no session passes for another client or harness. Written like resource tags, but a separate set: resource tags say what a resource is, context tags where a session is.

**Request tags**: Context tags a session sends itself: in the `X-Agx-Tags` header, with `hub_set_context` (kept for the session) or in a request's `_meta["agx-hub/tags"]` (for that request): `project:foo`.

**Organization**: The people one agx hub serves, a person or a small team; one per hub, created with the first owner. Nobody creates, deletes or leaves it; owners and admins rename it on the Settings page. Everything agx hub stores is scoped to it.

**Role**: What a member may do: `owner`, `admin` or `member`. Owners and admins change the organization's configuration and its members; admins cannot invite, change or remove owners, and the organization keeps at least one owner. Every member approves their own agents' calls.

**Resource**: An MCP server, skill, instructions or prompt (kind `mcp_server`, `skill`, `instructions`, `prompt`) defined in agx hub: the organization's, or a member's personal one that only they get until an owner or admin shares it.

**Upstream server**: An external MCP server agx hub connects to on a user's or team's behalf.
_Avoid_: Backend, provider

**Proxied URI**: The URI agx hub serves an upstream resource under: `agx-hub+<serverId>:<upstream URI>`.

**Event**: A change one replica announces to every replica (over PostgreSQL `LISTEN`/`NOTIFY`), so the sessions it concerns are told to list again.

**Connection**: A user's personal sign-in to one upstream MCP server, made with one of the personal auth methods it allows, under a short name unique per user and server (`default`, `work`, `client-x`). A user with several accounts on one server keeps a connection for each; the first is `default`. A rule that turns a server on may name a connection; without one, `default` is used. Shared credentials are no connections and ignore the name.

**Credential**: A stored secret agx hub reaches upstream with that is not a connection: a token, headers or an OAuth sign-in shared by the organization or a team, or a member's own Git credential.

**Personal Git credential**: A member's own token or headers, bound to no server, that only their personal skill sources fetch with.

**Auth method**: One way agx hub may authenticate to an upstream server: none, an OAuth configuration, a personal token or headers, or a shared credential. A server allows several.

**Tool policy**: What agx hub does with a call to an upstream tool: `allow`, `ask` (the user approves first) or `block` (the tool is hidden). Set on the server (its definition) as a default and per tool; rules may only tighten it. A call gets the strictest of what the server's own policy and every applying tightening give the tool (`block` > `ask` > `allow`), so a `block` on the server always holds, and loosening means changing the server.

**Tightening**: A stricter tool policy a rule sets for an MCP server it turns on or offers, where the rule applies: a floor for every tool of it and `ask` or `block` per tool name or per **tool pattern** (`delete_*`, `*_write`, `*`: `*` matches any characters, the only wildcard). For a tool, its own name wins over patterns, then the pattern with the most literal characters, then, between patterns as long, the stricter policy. Any number apply at once, whatever later rules turn on or off.

**On request**: The third effect a rule has on its targets, besides on and off (its `offer` list, action `request`). The harness sees the resource exists and what it is for (in the server instructions), but none of its tools or content, until the user grants it. It follows the same precedence as on and off; an enforced resource stays on.

**Approval**: A user's decision on an `ask` call, a destructive management change or an access request, made in the web app when the harness cannot ask itself. An approved call lets the same call (same user, client, server, tool and arguments) through once, shortly after, or the tool for the session.

**Access request**: A session asking the user, through `hub_request_access` with a reason, to turn on a resource that is on request for it: inline as a form elicitation when the harness answers one, else on the Approvals page, with a link for the agent to pass on.

**Grant**: What the user allows: `once` (an `ask` call), `session` (an `ask` tool, or a resource on request, for the rest of the session; kept with its context, no rule), `hours` (a rule of theirs turning the resource on in the current place, until its expiry) or `always` (the same rule for good). Rules never loosen, so an `ask` tool is granted once or for the session only. The current place is where My setup's switch would act: the project (path or remote), else the client.

**Expiry**: When a rule stops applying (`expires_at`, set by an `hours` grant). Part of what a rule is, so a time-limited grant never makes a lasting batch expire; an expired rule is left out of selections and lists, and the cleanup worker deletes it.

**Manage permission**: What lets a client's sessions change agx hub through the management tools: the client's `manage` setting (Clients page). Without it a session only uses what it is served.

**Management tools**: The `hub_*` tools of `/mcp` that change configuration as the session's user, with the web app's permission checks: `hub_list`, `hub_get`, `hub_apply`, `hub_explain`, `hub_connect`, `hub_add_mcp_server`, `hub_import_skills`, `hub_edit_skill`.

**Configuration revision**: A per-organization counter every write to resources, bundles and rules bumps; `hub_apply` refuses a batch made against an older one.

**Secret request**: A one-time link for a user to paste a token or headers for their connection in agx hub, so the secret never passes through their agent. Bound to the user and server; expires.

**Tag**: A label on resources, given by people or by agx hub (`host:`, `repo:`, `source:`). Lists filter by it; a rule or bundle naming a tag reaches every resource with it, including ones tagged later.

**Bundle**: A named selection of resources, which may include other bundles and tags.
_Avoid_: Preset, profile

**Rule**: Turns targets (resources, bundles and tags) on, puts them on request and turns them off for its owner when its conditions hold, and may tighten the tool policy of MCP servers it turns on or offers. It holds three lists of targets: `on` (action `add`), `offer` (on request, action `request`) and `off` (action `remove`), a target in one of them at most, and applies them in that order, so turning a bundle on and one resource of it off leaves that one off. Owner, conditions, mode and expiry are what a rule is: an owner has one rule for each, holding a batch of targets, so turning something on where such a rule exists puts it in that rule's `on` list, out of another of its lists.
_Avoid_: Scope rule, level

**Owner**: Whom a rule belongs to, and so its tier: the organization, a team, or one person ("me"); stored as `org`, `team`, `user`. Org rules apply first, then team rules, then a person's own, which therefore win. Teams apply among themselves by name, then ID.

**Target**: One thing in a rule's list (`on`, `offer`, `off`): a resource (an MCP server with a connection, optionally), a bundle or a resource tag.

**Condition**: When a rule applies: `tags` (context tags), `path` (globs over the context's path and its ancestors) or `gitRemote` (globs over `host/owner/repo`). Tags group by key, the part before the first `:`; each group, and every other condition, must hold, and any value of one may match; none means always. Among one owner's rules, more conditions (each tag group one) win, then the deeper pattern, then the newer rule.
Grouping by key rather than writing groups out: one flat tag list is all a picker edits and all a rule shows, yet it says "codex or opencode, on a work client" (`harness:codex`, `harness:opencode`, `work`); explain steps show the tags that held each group. Tags of different meanings get different keys, so "any of" falls to tags of one kind; requiring two keyless tags at once is the one thing it cannot say, and a key (`env:work`, `role:ci`) says it.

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
