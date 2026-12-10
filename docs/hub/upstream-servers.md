# Upstream MCP servers

An MCP server resource names its URL, the ways agx hub may authenticate to it, and a tool policy (`allow`, `ask`, `block`, per server and per tool). Where these live in agx hub's model is in [design.md § Three layers per resource](design.md#2-three-layers-per-resource).

## Adding a server

Members add MCP servers (and other resources) for themselves. A personal resource goes only to its owner, until an owner or admin shares it with a team or everyone (`POST /api/resources/:id/share`), which makes it the organization's and assigns it with a cascade mode.

Adding a server starts from its URL. `POST /api/resources/probe` says whether it answers, speaks MCP, wants authentication, and how (protected resource and authorization server metadata, dynamic registration, scopes). Until its audience is chosen the server is a draft that nobody gets, so its owner can connect and load its tools first.

Probes refuse private addresses unless `AGX_HUB_ALLOWED_NETWORKS` allows them ([deploying.md](deploying.md#network-guard)).

## Auth methods

A server allows one or more of:

- none (anonymous);
- one or more OAuth configurations, each with its own key, client and redirect;
- a personal token;
- personal headers;
- shared credentials of the organization or a team.

A call uses, in order:

1. the user's own connection, made with one of the personal methods;
2. else the first of its shared credentials that applies to them (the organization's, or a team's they are in);
3. else no credential, when the server allows none;
4. otherwise `hub_get_context` asks them to connect.

## Connections

A user may keep several connections to one server, one per account, each under a name (`default`, `work`, `client-x`); the first is `default`. Connections are renamed, deleted and reordered on the Connections page and the server's page: drag a row by its handle, or use Move up and Move down in its menu. They list in the order you put them in, then `default` first and the rest by name; the order is only for showing them, which connection serves is still chosen by name.

- A rule (or `hub_apply enable {target: {resource, connection}}`) may turn a server on with a named connection; without one it uses `default`.
- When a context turns one server on with two connections, both are served: the default one (or the first) under the server's ID, the other as `<serverId>-<connection>__<tool>` (prompts and resources likewise). Identical server and connection pairs count once.
- A named connection other than `default` is the user's own: when they lack it, `hub_get_context` and Explain report it as needing their sign-in, with a link for that connection. No shared credential stands in.
- A removal that names no connection turns every connection of the server off.

`hub_get_context` reports each selected server: served, failing, or waiting for you to connect it (with a link).

## OAuth

The Connections page holds shared credentials (bearer token, headers or OAuth; owners and admins) and your own connections.

- OAuth discovers the server's authorization server, registers agx hub dynamically unless an OAuth client ID is given, and signs in with PKCE.
- **Callback**: `<AGX_HUB_PUBLIC_URL>/oauth/upstream/callback`. Providers that only redirect to loopback use `http://localhost:<port>/callback` instead: the browser fails to load it, and you paste its address into agx hub.
- **Sign-in window**: Sign in opens the provider in a popup (or behind an Open sign-in link when the browser blocks popups), and the page waits with Cancel. The callback answers a short page in that window: signed in (it closes itself) or why it failed. It announces the result to the agx hub pages open in the same browser (`BroadcastChannel`), and the waiting page also checks the credential every few seconds and on focus, so a link `hub_connect` handed out or a tab opened by hand ends the wait too. The wait gives up after 10 minutes; an error the provider shows without redirecting back leaves it to Cancel and Try again.
- A personal connection keeps its dynamic registration per user and server, across sign-ins and disconnects. It registers again when the issuer or redirect URI changes, or when no sign-in with the kept registration has got tokens yet: authorization servers may delete registrations that were never granted, and then show an error page (`invalid_client`) instead of redirecting back, so agx hub could not notice on its own.
- When the authorization server refuses agx hub's OAuth client itself (`invalid_client` or `unauthorized_client`, from the token endpoint on sign-in or refresh, or redirected back to the callback), agx hub drops the kept registration and says the provider no longer accepts it; connecting again registers a new one.

### Refresh and revocation

- OAuth tokens refresh when they expire or the server answers 401, once per credential across replicas. The refresh holds the credential's row lock (`SELECT … FOR UPDATE`, at most 30 seconds for the token endpoint), and whoever waited takes the token it stored, so a rotating refresh token is never spent twice.
- Removing an OAuth connection or shared credential revokes its refresh and access tokens upstream (RFC 7009) when the authorization server advertises a `revocation_endpoint`. A failed revocation is logged and the removal goes ahead.

## Calls

- **Progress**: the harness's progress requests pass through (`notifications/progress`, under the harness's own progress token).
- **Logs**: the server's log messages (`notifications/message`) reach the call whose response stream carried them. A message on no call's stream (a 2025-era server's GET stream) reaches the calls in flight through that upstream link only when they all run for the same user, and is dropped otherwise, since a shared credential's link carries several users' calls.
- **Cancel**: cancelling a call cancels it upstream, from whichever replica the harness's cancellation reaches.
- **Timeout**: a call that takes longer than the server's `callTimeoutSeconds` (default 120) is cancelled upstream and answers a timeout error.

Every call is in the audit log (Tool calls page), without its arguments.

## Approvals

`ask` tools follow the flow in [design.md § Tool calls](design.md#4-tool-calls):

- **Inline**: when the harness supports elicitation (2026-07-28 revision), agx hub asks there, showing the call's arguments. An answer that does not fit the form (a boolean `approve`, and for upstream tools an optional `remember`: `once` or `session`) refuses the call.
- **In the web app**: otherwise (or when the harness cancelled the elicitation instead of answering it) the call waits for a decision on the Approvals page, telling the harness the link as a log message and, when it asked for progress, as progress. It shows the arguments (secret-looking values hidden, cut to a few KB, stored encrypted). Approved within `AGX_HUB_BACKGROUND_AFTER` (default 45 seconds), the call runs and answers inline (or detaches as `running` if execution exceeds the remaining wait); denied, it is refused. If no decision comes within `AGX_HUB_BACKGROUND_AFTER`, the call detaches cleanly and returns a non-error result with `{ status: "pending_approval", call_id, server, tool, approval_url, next }`. The call stays pending durably across restarts; when the user later approves it, agx hub executes it using their current connection and stores the outcome (`completed` or `failed`), or settles it as `denied` / `expired`. Agents inspect, wait on, list, or register Standard Webhooks HTTPS callbacks (`webhook-id`, `webhook-timestamp`, `webhook-signature`) for background calls using `hub_call_start`, `hub_call_status`, `hub_call_wait`, `hub_call_list`, and `hub_call_watch`. The Approvals page shows `approved · running`, `approved · done`, or `approved · failed` as the background call progresses.

### On request

Resources on request are named in the server instructions. `hub_request_access {resource, reason}` asks the user the same two ways, and they allow it for the session, for some hours or always in the current place (see [design.md § Tool calls](design.md#4-tool-calls)).

## Prompts and resources

- **Upstream prompts** are listed as `<serverId>__<prompt>`, like tools, with argument completions passed through.
- **agx hub's prompt resources** are served as MCP prompts named by their ID: `{{argument}}` in the template becomes the argument's value (an optional one without a value becomes empty; a required one must be given).
- **Resources and resource templates** are listed under `agx-hub+<serverId>:<upstream URI>`, e.g. `agx-hub+github:repo://acme/api/README.md`. Two servers may serve the same URI, so the URI must name its server; the prefixed scheme keeps the upstream URI verbatim. It reverses by stripping the prefix (no escaping), keeps a template a template that expands the same way, and stops a harness from mistaking a remote server's `file://` URI for a local file.
- URIs inside tool results and prompt messages are passed on unchanged.

## Change notifications

agx hub tells harnesses when what they are served changes:

- after `hub_set_context` (any request of the same session);
- when the organization's resources, bundles, rules, teams or credentials change;
- when a skill source moves to another version or a local skill is saved ([skills.md](skills.md#change-notifications));
- when an upstream server announces a change of its lists or of a subscribed resource.

agx hub keeps its link to each upstream server open, listening, for as long as a harness listens, and drops its cached lists when the server announces a change.

Changes travel between replicas over PostgreSQL `LISTEN`/`NOTIFY` (channel `agx_hub_events`), so a harness hears about a change made through any replica. Every event is also appended to `bus_events`, kept an hour: a replica whose listening connection dropped replays every event it missed once it reconnects. Only when the log no longer reaches back that far does it tell its harnesses that anything may have changed.

## Compatibility

| What                                              | 2025-era harnesses (stateless fallback)                        | 2026-07-28 harnesses                    |
| ------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------- |
| Tools, prompts, resources, templates, completions | yes                                                            | yes                                     |
| `tools`/`prompts`/`resources` `list_changed`      | yes, on the GET stream the SDK client opens after `initialize` | yes, on `subscriptions/listen` streams  |
| `resources/updated` for subscribed resources      | no: there is no MCP session to subscribe in                    | yes, for the URIs a listen stream names |
| Progress and log messages of a call               | yes, on the call's response stream                             | yes, on the call's response stream      |
| Cancelling a call                                 | yes (`notifications/cancelled`, on any replica)                | yes (closing the call's stream)         |
| Elicitation for `ask` tools                       | no: approve in the web app                                     | yes, inline                             |
| Sampling                                          | no                                                             | no                                      |

## Trying it out

The demo server (`pnpm --filter @agx-hub/server demo:mcp`) exercises most of this: a prompt, handbook resources, a `build_report` tool that reports progress, and `POST /demo/freeze`, which changes its tools and announces it. See [development.md](development.md#demo-data).
