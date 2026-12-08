# Glossary

**Harness**: A coding-agent client (Claude Code, Codex, OpenCode, …) that connects to agx hub's MCP endpoint.

**Machine**: A named host the user runs harnesses on. Every harness credential is bound to one. It gives a context the tags `machine:<name>` and its own tags (`work`, `server`), so rules match one machine or a group of them.

**Harness name**: Which harness a connection comes from: `claude-code`, `codex`, `opencode`, `cursor`, or another client's own name as a slug. Taken from the `X-Agx-Harness` header a launcher sends (agx's `claude` is `claude-code`), else the MCP `clientInfo.name` it sends, else its OAuth client's registered name, all trusted as sent; kept with its context, which carries it as the tag `harness:<name>`. A launcher's `X-Agx-Harness-Name` (the harness definition it started: `codex-lb`) adds the tag `harness-name:<name>`.

**Tool loading**: How a harness credential gets upstream tools: `native` (listed as `<serverId>__<tool>`, the default) or `search` (only `search_tools` and `call_tool`). Set per API token and per OAuth grant, not per server.

**Context**: What a connection is working on: a path on its machine (with its Git remote, when known), or a Git remote, and its context tags. Trusted; a launcher such as agx sends the context of the launch in `X-Agx-*` request headers, the agent changes it with `set_context`, which wins.

**Context tag**: A label on a connection's context, which rules' tag conditions match: agx hub's own (`harness:<name>`, `harness-name:<name>`, `machine:<name>`, the machine's tags), the harness credential's (an API token's or OAuth grant's tags: `ci`, `env:work`) and the client's (sent in the `X-Agx-Tags` header, with `set_context` or in a request's `_meta`: `project:foo`). The keys `harness:`, `harness-name:` and `machine:` are agx hub's alone: such tags from a credential or client are dropped, so no harness passes for another machine or harness. Written like resource tags, but a separate set: resource tags say what a resource is, context tags where a connection is.

**Organization**: The people one agx hub serves, a person or a small team; one per hub, created with the first owner. Nobody creates, deletes or leaves it; owners and admins rename it on the Settings page. Everything agx hub stores is scoped to it.

**Role**: What a member may do: `owner`, `admin` or `member`. Owners and admins change the organization's configuration and its members; admins cannot invite, change or remove owners, and the organization keeps at least one owner. Every member approves their own agents' calls.

**Resource**: An MCP server, skill, instructions or prompt defined in agx hub: the organization's, or a member's personal one that only they get until an owner or admin shares it.

**Upstream server**: An external MCP server agx hub connects to on a user's or team's behalf.
_Avoid_: Backend, provider

**Proxied URI**: The URI agx hub serves an upstream resource under: `agx-hub+<serverId>:<upstream URI>`.

**Event**: A change one replica announces to every replica (over PostgreSQL `LISTEN`/`NOTIFY`), so the MCP connections it concerns are told to list again.

**Credential**: What agx hub uses to reach an upstream server or a private skill repository: a token, a header or an OAuth grant. Shared by the organization or a team, or personal: a connection, or a personal Git credential.

**Personal Git credential**: A member's own token or headers, bound to no server, that only their personal skill sources fetch with.

**Auth method**: One way agx hub may authenticate to an upstream server: none, an OAuth configuration, a personal token or headers, or a shared credential. A server allows several.

**Connection**: A user's personal credential for one upstream server, made with one of the personal auth methods it allows, under a short name unique per user and server (`default`, `work`, a client's name). A user with several accounts on one server keeps a connection for each; the first is `default`. A rule that turns a server on may name a connection; without one, `default` is used. Shared credentials are no connections and ignore the name.

**Tool policy**: What agx hub does with a call to an upstream tool: `allow`, `ask` (the user approves first) or `block` (the tool is hidden). Set on the server (its definition) as a default and per tool; rules may only tighten it. A call gets the strictest of the server's own and every applying tightening (`block` > `ask` > `allow`), so a `block` on the server always holds, and loosening means changing the server.

**Tightening**: A stricter tool policy a rule sets for an MCP server among its targets, where the rule applies: a floor for every tool of it and per-tool `ask` or `block`. Only rules that turn something on or put it on request carry them; any number apply at once, whatever later rules turn on or off.

**On request**: The third effect a rule has on its targets, besides on and off (action `request`). The harness sees the resource exists and what it is for (in the server instructions), but none of its tools or content, until the user grants it. It follows the same precedence as on and off; an enforced resource stays on.

**Approval**: A user's decision on an `ask` call, a destructive management change or an access request, made in the web app when the harness cannot ask itself. An approved call lets the same call (same user, machine, server, tool and arguments) through once, shortly after, or the tool for the session.

**Access request**: A session asking the user, through `request_access` with a reason, to turn on a resource that is on request for it: inline as a form elicitation when the harness answers one, else on the Approvals page, with a link for the agent to pass on.

**Grant**: What the user allows: `once` (an `ask` call), `session` (an `ask` tool, or a resource on request, for the rest of the harness's session; kept with its context, no rule), `hours` (a rule of theirs turning the resource on in the current place, until its expiry) or `always` (the same rule for good). Rules never loosen, so an `ask` tool is granted once or for the session only. The current place is where My setup's switch would act: the project (path or remote), else the machine.

**Expiry**: When a rule stops applying (`expiresAt`, set by an `hours` grant). Part of what a rule is, so a time-limited grant never makes a lasting batch expire; an expired rule is left out of selections and lists, and the cleanup worker deletes it.

**Manage permission**: What lets a harness credential change agx hub through the management tools: an API token made with manage access, or an OAuth grant with the `agx-hub:manage` scope. Without it a connection only uses what it is served.

**Management tools**: The `hub_*` tools of `/mcp` that change configuration as the connection's user, with the web app's permission checks.

**Configuration revision**: A per-organization counter every write to resources, bundles and rules bumps; `hub_apply` refuses a batch made against an older one.

**Secret request**: A one-time link for a user to paste a token or headers for their connection in agx hub, so the secret never passes through their agent. Bound to the user and server; expires.

**Tag**: A label on resources, given by people or by agx hub (`host:`, `repo:`, `source:`). Lists filter by it; a rule or bundle naming a tag reaches every resource with it, including ones tagged later.

**Bundle**: A named selection of resources, which may include other bundles and tags.
_Avoid_: Preset, profile

**Rule**: Turns its targets (resources, bundles and tags) on, puts them on request or turns them off for its owner when its conditions hold, and may tighten the tool policy of MCP servers among them. Owner, conditions, action, mode and expiry are what a rule is: an owner has one rule for each, holding a batch of targets, so turning something on where such a rule exists adds it to that rule.
_Avoid_: Scope rule, level

**Owner**: Whom a rule belongs to, and so its tier: the organization, a team, or one person ("me"). Org rules apply first, then team rules, then a person's own, which therefore win. Teams apply among themselves by name, then ID.

**Target**: One thing a rule adds or removes: a resource (an MCP server with a connection, optionally), a bundle or a resource tag.

**Condition**: When a rule applies: `tags` (context tags), `path` (globs over the context's path and its ancestors) or `gitRemote` (globs over `host/owner/repo`). Tags group by key, the part before the first `:`; each group, and every other condition, must hold, and any value of one may match; none means always. Among one owner's rules, more conditions (each tag group one) win, then the deeper pattern, then the newer rule.
Grouping by key rather than writing groups out: one flat tag list is all a picker edits and all a rule shows, yet it says "codex or opencode, on a work machine" (`harness:codex`, `harness:opencode`, `work`); explain steps show the tags that held each group. Tags of different meanings get different keys, so "any of" falls to tags of one kind; requiring two keyless tags at once is the one thing it cannot say, and a key (`env:work`, `role:ci`) says it.

**Cascade mode**: How an organization's or team's addition reaches members: `enforce`, `default` or `optional`. A person's own rules and every removal count as `default`.

**Selection**: The resources a connection gets for its context, with the provenance of each. An MCP server in it lists the connections it is used with; on with two, each is served under its own tool namespace (`<serverId>__<tool>` for the first, `<serverId>-<connection>__<tool>` for the other).

**Skill source**: Where skill versions come from: a Git repository, path and update policy, or a local source. The organization's, or a member's personal one, which like a personal resource only they (and owners and admins) see and change; its skill resources are created personal, so only they get them until an owner or admin shares one.

**Personal source**: A skill source a member made for themselves: a local source of their own, or a repository fetched with their personal Git credential, which makes a source personal whatever was asked.
What a personal credential reads is what its owner may read, so a source fetched with it starts as theirs: its skills reach others only when an owner or admin shares a resource, a deliberate step, and from then on whoever gets it gets that content. Warning-and-allow on an organization's source was rejected: a token's reach would silently become everyone's. Shared credentials stay the managers' to use; an organization's source never takes a personal one.

**Local source**: A skill source kept in agx hub, whose skills are created, forked and edited there; each save is a new skill version.

**Fork**: A skill copied from a version of any source's skill into a local source. It records its origin and fork point, the upstream version it last matched, to tell when upstream moved on.

**Skill version**: One imported, immutable tree of a skill's files, addressed by the hash of its manifest.

**Blob store**: The deployment's storage for file contents by SHA-256, in PostgreSQL.

**Master key**: The one key, from the environment, that encrypts credentials and secrets at rest.

**Deleted**: A resource, bundle, rule, skill source, team, machine or credential someone deleted: out of every list, selection and sign-in at once, along with what hangs off it (a rule's target naming it, a team's rules), but kept for `AGX_HUB_DELETED_RETENTION` so it could be restored; then the cleanup worker removes it for good. A deleted credential loses its secret sooner. Its ID is free at once: something created under it is new, and takes over nothing of the deleted one.
_Avoid_: Trash, archived, removed (for what is only deleted)
