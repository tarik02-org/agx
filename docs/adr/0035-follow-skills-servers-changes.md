# Follow the changes of servers serving skills

Status: accepted. Revises ADR 0034, which left subscribing for later.

ADR 0034 refreshed a server's skills only when a launch found them older than five minutes. A
skill edited on a hub reached resource leases up to five minutes later, and only once a launch
started. Holding a stream per launch was rejected as too costly. One stream per server
definition costs little, and only a stream gives leases a skill as soon as it changes.

## One stream per server definition in use

The daemon holds one notification stream for each server definition with `skills: true` that a
running launch materializes skills from. It opens the stream through the endpoint of one of
those launches, as fetches go, so that launch's selection, credentials and inputs apply. When
that launch ends, the stream moves to another launch's endpoint. When no launch uses the server,
the stream closes. A server that a harness loads natively, or that no launch selects, gets no
stream.

The stream is a `subscriptions/listen` request of the sessionless 2026-07-28 revision. A server
that rejects it gets the GET stream of an initialized 2025-era session instead. Both subscribe to
`skill://index.json` where the server allows resource subscriptions.

## What counts as a change

The MCP Skills extension (SEP-2640) defines no notification of its own. A server announces
changed skills as changed resources. So `notifications/resources/list_changed` and
`notifications/resources/updated` for a `skill://` URI each start a fetch of that server's
skills. The fetch waits a quarter of a second for more notifications, so a burst of them
fetches once. A stream that drops opens again after a second, and the fetch after it catches
the changes it missed. A failing stream backs off up to five minutes. A server that needs a
login, does not declare the extension, or keeps no stream is tried again only every five
minutes. The five-minute refresh stays as the fallback for servers that never notify.

Fetched skills reach launches as before. Resource leases take them at the next reconciliation
(ADR 0033). A process launch keeps the skills it started with. A fetch whose content is
unchanged writes no new skill directory and no new harness copy. Both are named by their
content.

## Considered options

- A stream per launch. Rejected: launches of one server would each hold a stream to it.
- Waiting for `notifications/skills/list_changed`. Rejected: the final extension does not define
  it, and servers that follow it send resource notifications.
- Fetching every skill file again on `resources/updated` for one file. Not needed: a fetch reads
  every file anyway, and the cache keeps content seen before.
