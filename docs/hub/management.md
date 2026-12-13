# Managing agx hub from an agent

Next to the web app, a harness can manage agx hub itself: add and connect MCP servers, import and edit skills, label things, manage named contexts, and create or update named rules. It acts as its user, through the same services and permission checks as the web app:

- members change their own resources, rules and personal skill sources;
- owners and admins also change the organization's resources, bundles and skill sources.

## Permission

Only sessions of a client allowed to manage agx hub get the management tools. Others see just agx hub's [own tools](harnesses.md#agx-hubs-own-tools) and what they are served.

Manage is the client's setting: **Let its harnesses manage agx hub** on the Clients page, off for a new client. It holds for every credential of the client, API tokens and OAuth grants alike, so signing a harness in for a client gives it what the client allows. The tools can do nothing the user could not do in the web app, and destructive changes still ask first.

## Tools

| Tool                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hub_list`           | Resources (by kind, label, query), bundles, contexts, rules, skill sources, connections, credentials, teams or clients, paged; answers the configuration revision                                                                                                                                                                                                                                                                                                                                              |
| `hub_get`            | One resource, bundle, context, rule, skill source, skill (with its files) or connection in full, with why it is on or off; never a secret                                                                                                                                                                                                                                                                                                                                                                      |
| `hub_apply`          | A batch of changes in one transaction, against `expected_revision`: create, update, label, delete resources; create, update, delete named contexts; create/update/delete named rules (`create_rule`, `update_rule`, `delete_rule`) with `name`, `description`, `enabled`, `priority`, `context_id`, lists, conditions, and standalone/label/`*`/annotation-aware tool policy tightenings; quick `enable`/`request`/`disable`; share; bundles (org or personal); `update_client` (name and signals); disconnect |
| `hub_add_mcp_server` | Probes a URL, adds the server as yours with the auth the probe suggests, turns it on, and answers the sign-in link                                                                                                                                                                                                                                                                                                                                                                                             |
| `hub_connect`        | Starts your connection to a server (`connection`: its name, `default` unless given; a new name adds one): an OAuth link, or a one-time link to paste a token or headers; a URL-mode elicitation where the harness supports one                                                                                                                                                                                                                                                                                 |
| `hub_import_skills`  | Previews or imports a Git repository's skills as a skill source: a member's own, or the organization's from owners and admins                                                                                                                                                                                                                                                                                                                                                                                  |
| `hub_edit_skill`     | Creates, edits (changed files only, with a message) or deletes a skill of a local source: members in their own sources                                                                                                                                                                                                                                                                                                                                                                                         |
| `hub_explain`        | Why each resource, or one, is on or off on this client, here or for another path or remote                                                                                                                                                                                                                                                                                                                                                                                                                     |

Arguments and results are snake_case (`expected_revision`, `resource_id`, `served_name`). In `when` conditions, `"here"` is this session's path or remote, and the signals `harness:this` and `client:this` stand for this session's harness and client. The server instructions tell a managing harness about the tools, and each tool's description carries short examples.

## Guarantees

- **Atomic and current**: every write to resources, bundles and rules bumps the organization's configuration revision (a database trigger, whoever writes). `hub_apply` locks it, compares it with `expected_revision` and runs every change in one transaction, so a batch made from a stale read, or one whose change fails, applies nothing.
- **Secrets never pass through the model**: no tool takes a token, header or client secret. Token and header methods get a one-time link to an agx hub page instead ([design.md § Security notes](design.md#6-security-notes)); harnesses that declare URL-mode elicitation get it as one.
- **Destructive changes ask first**: deleting a resource or bundle, dropping a connection and deleting a skill go through the same step as `ask` tools ([upstream-servers.md](upstream-servers.md#approvals)): an elicitation where the harness answers one, else the call waits for the decision on the Approvals page and then applies the change, detaching to a durable `pending_approval` background call if no decision comes within `AGX_HUB_BACKGROUND_AFTER`. Management calls that change something are in the audit log as `agx hub / <tool>`.
- **Changes show up at once**: they are announced like changes made in the web app, so connected harnesses get `list_changed` and list the new servers, skills and prompts in the same session.

## Example session

With a harness on a client that may manage agx hub:

> **You**: Add the Linear MCP server and turn it on only on this client.
>
> **Agent** calls `hub_add_mcp_server {"url": "https://mcp.linear.app/mcp", "enable": "client"}` and gets `{"id": "linear", "sign_in": "oauth at https://mcp.linear.app", "link": "https://mcp.linear.app/authorize?…"}`.
>
> **Agent**: I added Linear. Sign in here: https://mcp.linear.app/authorize?…
>
> _(you sign in; agx hub sends `tools/list_changed`, and `linear__*` tools appear)_
>
> **You**: Import our team's skills from github.com/acme/skills and turn them on for me.
>
> **Agent** calls `hub_import_skills {"repository_url": "https://github.com/acme/skills"}`, then `hub_list {}` (revision 41), then `hub_apply {"expected_revision": 41, "changes": [{"op": "enable", "target": {"label": "repo:acme/skills"}}]}`.
>
> **You**: Why don't I get the `deploy` prompt here?
>
> **Agent** calls `hub_explain {"resource_id": "deploy"}`: `"Site exclusions" (me when path /work/site): remove -> removed`.
>
> **You**: Turn the Linear server on in this project, but only in Codex.
>
> **Agent** calls `hub_apply {"changes": [{"op": "enable", "target": {"resource": "linear"}, "when": {"path": "here", "signals": "harness:this"}}]}`.
