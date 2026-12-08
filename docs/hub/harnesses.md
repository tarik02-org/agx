# Connecting a harness

A **harness** is a coding-agent client. It connects to one endpoint, `<AGX_HUB_PUBLIC_URL>/mcp`, with a credential bound to a machine. Terms are defined in [GLOSSARY.md](GLOSSARY.md); the overall flow is in [design.md](design.md#1-the-big-picture).

## Credentials and machines

Every harness credential is bound to a machine (Machines page), and a machine to the organization it was created in. A credential acts in its machine's organization while its user is a member there; after they leave, it acts in no organization (no selection).

- **MCP OAuth**: point the harness at `<AGX_HUB_PUBLIC_URL>/mcp`. It gets `401` with `WWW-Authenticate: Bearer resource_metadata=…`, finds the authorization server (`/api/auth`) through the protected resource metadata, registers itself and sends you to the consent page, where you pick or create the machine.
- **API token**: create one on the API tokens page (pick or create the machine, and whether it may [manage agx hub](management.md)), copy the secret once and send it as `Authorization: Bearer bk_…`.

## Tool loading

Each credential (an API token, or an OAuth grant: a harness signed in on a machine) chooses how its harness gets MCP server tools, on the API tokens or Signed-in harnesses page:

| Setting                    | Value    | What the harness lists                                                                   |
| -------------------------- | -------- | ---------------------------------------------------------------------------------------- |
| **Tools in the list**      | `native` | Every tool as `<serverId>__<tool>` (default); harnesses that load on demand do so itself |
| **Tools via search_tools** | `search` | Only `search_tools` and `call_tool`, for a harness that would put every tool in context  |

Search splits the query and each tool's name, title and description into words. It ranks exact words over prefixes over partial overlaps, and the name and title over the description, and breaks ties by server and tool name.

## Harness name

agx hub knows which harness a connection comes from: the `X-Agx-Harness` header a launcher sends (below), else the MCP `clientInfo.name` it sends (at `initialize`, or in every request's `_meta`), else the name its OAuth client registered with. The header comes first because a launcher such as agx may connect every harness it starts through its own OAuth client, which would otherwise name the launcher. All three are client-asserted, trusted as sent. The name is normalized to `claude-code`, `codex`, `opencode`, `cursor` or the client's own name as a slug (agx's `claude` is `claude-code`), and kept with the connection's context.

## Context and context tags

A connection's **context** is the path it works in, its Git remote or both, plus its context tags. Rules match it; how is explained once in [design.md § Computing a selection](design.md#3-computing-a-selection).

The path and remote come from the client, either way trusted as sent:

- **request headers**, in which a launcher such as agx sends the context of the launch: it puts them in the harness's MCP configuration, so the very first `tools/list` already selects by them. Each value is percent-encoded (`encodeURIComponent`); all are optional, and a malformed one is ignored:

  | Header             | Value                                       |
  | ------------------ | ------------------------------------------- |
  | `X-Agx-Cwd`        | The absolute working directory              |
  | `X-Agx-Git-Remote` | The Git remote URL of the repository there  |
  | `X-Agx-Tags`       | Context tags, comma-separated, each encoded |

  The same launcher names the harness it started in two more headers, plain tokens (lowercase letters, digits and `. _ -`, up to 64), ignored when malformed:

  | Header               | Value                                                                                              |
  | -------------------- | -------------------------------------------------------------------------------------------------- |
  | `X-Agx-Harness`      | agx's harness type: `claude`, `codex`, `pi`, `opencode`, `acp`; the [harness name](#harness-name)  |
  | `X-Agx-Harness-Name` | The name of the harness definition launched (`codex-lb`), as the context tag `harness-name:<name>` |

- **`set_context`**, which the agent calls, say after moving to another repository. Once it set a path or remote for the connection, that context wins over the headers'.

Context tags come from three places:

- **agx hub's own**: `harness:<name>` (the harness name above), `harness-name:<name>` (from `X-Agx-Harness-Name`, so a rule can tell `codex-lb` from plain `codex`), `machine:<name>` (the machine's name as a tag: `Work Laptop` is `machine:work-laptop`) and each of the machine's tags as is (`work`, set on the Machines page);
- **the credential's**: each API token and OAuth grant has editable tags (API tokens and Signed-in harnesses pages), so a token can be labelled `ci`;
- **the client's**: `X-Agx-Tags` on every request, `set_context {tags: ["project:foo"]}` for the connection, and `_meta["agx-hub/tags"]` for one request. They add up: `set_context` replaces only the tags it set before, so the launcher's tags stay whatever the agent sets.

The keys `harness:`, `harness-name:` and `machine:` are agx hub's alone: such tags from a credential or client are dropped.

`get_context` reports the context in use, the tags set with `set_context` (`clientTags`) and what the headers said (`headers`); `hub_explain` explains the same context.

## agx hub's own tools

| Tool          | Purpose                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| `whoami`      | The user, organization (the machine's, with the user's role in it, or `null`) and machine a connection acts for |
| `set_context` | Tells agx hub the working directory (`path`), repository (`gitRemote`) and client context tags (`tags`)         |
| `get_context` | The current selection: each resource and why, failing servers, ones waiting for the user to connect             |

After `set_context`, agx hub recomputes the selection; My setup in the web app shows the same, with what is on and why.

## Sessions

The context set with `set_context` is kept per credential. Harnesses that share one credential across several agents send `X-Agx-Session: <name>` to keep separate contexts; without it, one agent's `set_context` also overrides the headers of the others. The headers' context is not kept: it is read from each request.

## Server instructions

The server instructions are the selected instructions resources, by their order (lower first, default 500), then ID, each under a heading of its name. They open with a line naming the selected skills, also name the resources on request, and tell a managing harness about the management tools.

What each skill is for is in the description of the `get_skill` tool, one line per skill, where models look when they pick a tool; descriptions are cut shorter, down to names alone, to keep it within 2000 characters, as clients cut long tool descriptions.

Clients cut long server instructions without telling the model, so agx hub keeps them within `AGX_HUB_INSTRUCTIONS_BUDGET` (default 4000, counted in UTF-16 code units, as JavaScript's string length counts). Each part fits whole or is deferred, never cut. When something does not fit, agx hub keeps, in this order of priority:

1. the skills line and the management text;
2. the resources on request, when they take at most a quarter of the budget;
3. the instructions resources, by order; a later one that fits is kept even when an earlier one did not;
4. the resources on request, when longer.

The rest goes, in its usual order and under its name, into agx hub's `instructions` skill, served like any skill (the Skills extension, `get_skill`, `list_skills`) to that connection only, and only while something overflows. The instructions then open with a pointer that lists what was deferred and tells the model to read it now with `get_skill {"name":"instructions"}`. The name is agx hub's: a selected skill served under it is not served.

A launcher that fetches agx hub's instructions and delivers them through the harness's own system prompt rather than MCP's `initialize` field may send `X-Agx-Instructions: full`. agx hub then skips the budget, returns every section in full, and omits the `instructions` overflow skill. Any other value is ignored.
