# Connecting a harness

A **harness** is a coding-agent client. It connects to one endpoint, `<AGX_HUB_PUBLIC_URL>/mcp`, with a client credential of one of your clients. Terms are defined in [GLOSSARY.md](GLOSSARY.md); the overall flow is in [design.md](design.md#1-the-big-picture).

## Clients and their credentials

A **client** is where you run harnesses: a laptop, a CI job, an agent host (Clients page). It has a name and a slug made from the name when it is created (`Work Laptop` is `work-laptop`), which stays when you rename it. It decides what its sessions get: its context signals, its tool loading, and whether they may [manage agx hub](management.md).

Every **client credential** belongs to a client, and acts in the organization the client was created in while its user is a member there; after they leave, it acts in no organization (no selection). Credentials carry no settings of their own.

- **MCP OAuth**: point the harness at `<AGX_HUB_PUBLIC_URL>/mcp`. It gets `401` with `WWW-Authenticate: Bearer resource_metadata=…`, finds the authorization server (`/api/auth`) through the protected resource metadata, registers itself and sends you to the consent page, where you pick or create the client. The grant is listed under the client, where Sign out revokes it.
- **API token**: create one under the client on the Clients page, copy the secret once and send it as `Authorization: Bearer agxh_…`.

Deleting a client revokes its API tokens and OAuth grants, and drops its signal from your rules.

## Tool loading

Each client chooses how its harnesses get MCP server tools, on the Clients page:

| Setting                        | Value    | What the harness lists                                                                          |
| ------------------------------ | -------- | ----------------------------------------------------------------------------------------------- |
| **Tools in the list**          | `native` | Every tool as `<serverId>__<tool>` (default); harnesses that load on demand do so itself        |
| **Tools via hub_search_tools** | `search` | Only `hub_search_tools` and `hub_call_tool`, for a harness that would put every tool in context |

Search splits the query and each tool's name, title and description into words. It ranks exact words over prefixes over partial overlaps, and the name and title over the description, and breaks ties by server and tool name.

## Harness name

agx hub knows which harness a session comes from: the `X-Agx-Harness` header a launcher sends (below), taken as sent, else the MCP `clientInfo.name` the harness sends (at `initialize`, or in every request's `_meta`), else the name its OAuth client registered with. The header comes first because a launcher such as agx may connect every harness it starts through its own OAuth client, which would otherwise name the launcher. All three are client-asserted, trusted as sent. A `clientInfo` or OAuth client name is normalized to `claude-code`, `codex`, `opencode`, `cursor` or the name itself as a slug. The harness name is kept with the session's context.

## Sessions and context

A **session** is one harness run talking to `/mcp`: a client credential, plus the launch when its launcher names one. Its **context** is the path it works in, its Git remote or both, plus its context signals. Rules match it; how is explained once in [design.md § Computing a selection](design.md#3-computing-a-selection).

The path and remote come from the harness, either way trusted as sent:

- **request headers**, in which a launcher such as agx sends the context of the launch: it puts them in the harness's MCP configuration, so the very first `tools/list` already selects by them. Each value is percent-encoded (`encodeURIComponent`); all are optional, and a malformed one is ignored:

  | Header             | Value                                                                       |
  | ------------------ | --------------------------------------------------------------------------- |
  | `X-Agx-Cwd`        | The absolute working directory                                              |
  | `X-Agx-Git-Remote` | The Git remote URL of the repository there                                  |
  | `X-Agx-Signals`    | Context signals, comma-separated, each encoded (`X-Agx-Tags` also accepted) |

  The same launcher names the launch and the harness it started in three more headers, ignored when malformed:

  | Header                     | Value                                                                                                                         |
  | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
  | `X-Agx-Launch`             | The launcher's launch ID (up to 200 printable characters); a context is kept per launch ([below](#launches))                  |
  | `X-Agx-Harness`            | agx hub's harness name (`claude-code`, `codex`, `opencode`, `pi`, `acp`, …), a plain token: the [harness name](#harness-name) |
  | `X-Agx-Harness-Definition` | The harness definition launched (`codex-lb`), a plain token, as the context signal `harness-def:<definition>`                 |

  A plain token is lowercase letters, digits and `. _ -`, up to 64.

- **`hub_set_context`**, which the agent calls, say after moving to another repository: `path`, `git_remote` and `signals`. Once it set a path or remote for the session, that context wins over the headers'.

Context signals come from three sources:

- **the harness**: `harness:<name>` (the harness name above) and `harness-def:<definition>` (from `X-Agx-Harness-Definition`, so a rule can tell `codex-lb` from plain `codex`);
- **the client**: `client:<slug>` (`client:work-laptop`) and each of the client's own signals as is (`work`, `ci`, set on the Clients page);
- **the request**: `X-Agx-Signals` (or legacy `X-Agx-Tags`) on every request, `hub_set_context {"signals": ["project:foo"]}` for the session, and `_meta["agx-hub/signals"]` (or legacy `_meta["agx-hub/tags"]`) for one request. They add up: `hub_set_context` replaces only the signals it set before, so the launcher's signals stay whatever the agent sets.

The keys `harness:`, `harness-def:` and `client:` are agx hub's alone: such signals on a client or a request are dropped.

`hub_get_context` reports the client, the launch, the context in use, the signals set with `hub_set_context` (`request_signals`) and what the headers said (`headers`); `hub_explain` explains the same context.

### Launches

The context set with `hub_set_context`, and what the user granted for the session, are kept per client credential and launch. Harnesses that share one credential (several launches through one OAuth grant) send `X-Agx-Launch` to keep separate contexts; without it, one agent's `hub_set_context` also overrides the headers of the others. The headers' context is not kept: it is read from each request.

## agx hub's own tools

Every tool agx hub itself serves is named `hub_*`; its arguments and results are snake_case.

| Tool                                                     | Purpose                                                                                                                                                  |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hub_whoami`                                             | The user, organization (the client's, with the user's role in it, or `null`), client (with its signals, tool loading and `manage`) and credential in use |
| `hub_set_context`                                        | Tells agx hub the working directory (`path`), repository (`git_remote`) and request signals (`signals`)                                                  |
| `hub_get_context`                                        | The current selection: each resource and why, failing servers, ones waiting for the user to connect                                                      |
| `hub_request_access`                                     | Asks the user for a resource on request ([upstream-servers.md](upstream-servers.md#on-request))                                                          |
| `hub_search_tools`                                       | Finds upstream tools by words, each with its `input_schema`; listed with `search` tool loading, or while something is on request                         |
| `hub_call_tool`                                          | Calls an upstream tool by its served name                                                                                                                |
| `hub_list_skills`, `hub_get_skill`, `hub_get_skill_file` | Skills, for harnesses without the Skills extension ([skills.md](skills.md#serving))                                                                      |

A client with manage permission also gets the [management tools](management.md).

After `hub_set_context`, agx hub recomputes the selection; My setup in the web app shows the same, with what is on and why.

## Server instructions

The server instructions are the selected instructions resources, by their order (lower first, default 500), then ID, each under a heading of its name. They open with a line naming the selected skills, also name the resources on request, and tell a managing harness about the management tools.

What each skill is for is in the description of the `hub_get_skill` tool, one line per skill, where models look when they pick a tool; descriptions are cut shorter, down to names alone, to keep it within 2000 characters, as harnesses cut long tool descriptions.

Harnesses cut long server instructions without telling the model, so agx hub keeps them within `AGX_HUB_INSTRUCTIONS_BUDGET` (default 4000, counted in UTF-16 code units, as JavaScript's string length counts). Each part fits whole or is deferred, never cut. When something does not fit, agx hub keeps, in this order of priority:

1. the skills line and the management text;
2. the resources on request, when they take at most a quarter of the budget;
3. the instructions resources, by order; a later one that fits is kept even when an earlier one did not;
4. the resources on request, when longer.

The rest goes, in its usual order and under its name, into agx hub's `instructions` skill, served like any skill (the Skills extension, `hub_get_skill`, `hub_list_skills`) to that session only, and only while something overflows. The instructions then open with a pointer that lists what was deferred and tells the model to read it now with `hub_get_skill {"name":"instructions"}`. The name is agx hub's: a selected skill served under it is not served.

A launcher that fetches agx hub's instructions and delivers them through the harness's own system prompt rather than MCP's `initialize` field may send `X-Agx-Instructions: full`. agx hub then skips the budget, returns every section in full, and omits the `instructions` overflow skill. Any other value is ignored.

## System prompt edits

A `system_prompt` resource edits the system prompt an agx launcher gives a harness: the harness's default prompt (`target: base`) or what a host application such as T3 Code adds to it (`host`), by appending, prepending, replacing or patching it ([ADR 0018](../adr/0018-system-prompt-edits.md)). Rules select it like any resource, but only agx launchers apply it: a harness connecting to agx hub itself cannot change its own prompt, so it never sees one, and edits never go into the server instructions.

A rule turns an edit on or off, never offers it on request: the launcher applies it before the harness starts, so a grant mid-session could change nothing. A rule naming one in `offer` is refused; an `offer` that reaches one through a bundle or label is ignored, leaving the edit as the other rules leave it.

A launcher asks for them by sending `X-Agx-System-Prompts: 1` (any other value is ignored). Such a session gets, beside what every session gets:

- the resource `agx-hub://system-prompts` (`application/json`), listed and readable: `{"edits": [...]}`, one entry per selected `system_prompt` resource with its `id`, `name`, `target`, `mode`, `text`, `patch`, `order` and `on_miss`, in snake_case like agx's configuration. A configuration or selection change sends `notifications/resources/list_changed`, and `notifications/resources/updated` for this URI to streams subscribed to it;
- the tool `hub_put_system_prompt {harness, version, model, text}`, with which the launcher pushes a default prompt it captured (Claude Code's without its machine-specific sections, Codex's from its model catalog). agx hub keeps one per harness, version and model in the organization, a new push replacing the text, its SHA-256 and the time, and records the client it came through. Calls are audited like management changes.

Captured defaults are preview aids, nothing more. Any client of the organization may push one, whichever member's launcher it is, so agx hub trusts none of them: launches never read a default from agx hub (each launcher captures its own), and a push only changes what the web app previews against. Pushes are validated (a harness name as a slug, a version of up to 64 and a model of up to 128 characters, text of up to 400,000), and an organization keeps at most 200: a push beyond that deletes the one captured longest ago.

Members see the captured prompts in the web app (`GET /api/system-prompts/captured`, `GET /api/system-prompts/captured/<id>`) to preview edits against them; owners and admins delete them (`DELETE /api/system-prompts/captured/<id>`).
