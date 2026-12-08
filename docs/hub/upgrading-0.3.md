# Upgrading to 0.3

0.3 starts the hub's migrations over and changes what the database holds, how it is keyed and which secrets a deployment has. A database of an earlier version is upgraded once, by a script, before 0.3 first starts on it. It runs in one transaction: should anything fail, nothing changed.

## What changes

- **One secret.** `AGX_HUB_SECRET` replaces `AGX_HUB_MASTER_KEY` and `AGX_HUB_AUTH_SECRET`; agx hub derives every key from it ([configuration.md](configuration.md#environment-variables)). The script seals what the old master key sealed (shared credentials, connections, servers' OAuth client secrets and registrations) with the key derived from the new secret, and encrypts what Better Auth encrypted with the old auth secret (second factors, confidential OAuth clients' secrets) with the new Better Auth secret.
- **Clients.** Each machine becomes a client with the same random ID under the prefix `cli_`, its name, and a slug made from the name (`Work Laptop` is `work-laptop`). It takes the settings its API tokens and OAuth grants had each: all of their tags (but those under agx hub's own keys), `search` tool loading if any of them searched, and manage permission if any token was made with it or any grant had the `agx-hub:manage` scope. Its OAuth grants stay signed in: Better Auth's consents and tokens now name the client.
- **Rules** naming `machine:<name>` name `client:<slug>`, and `harness-name:<definition>` is `harness-def:<definition>`.
- **API tokens are not carried over.** Their secrets start with `bk_`; 0.3's start with `agxh_`. Create a token for each client on the Clients page and give it to the harness (or to agx) in place of the old one.
- **Deleted rows are gone.** What was deleted (resources, bundles, rules, skill sources, teams, machines, credentials) and everything hanging off it is not copied, nor are revoked tokens and rules of people who left.
- **Not copied, as they are short-lived or no longer apply:** OAuth sign-ins in progress, links to paste a secret, approvals, the event log, the contexts of API tokens, sessions (everyone signs in again) and verifications.
- **The audit log** keeps every call, with the client's name it had. What was recorded as the harness name is a harness definition when it looks like a launcher's (`codex-lb`), else the agent's own name.
- **Stored instructions and skills** are kept as they are. agx hub's tools are named `hub_*` now (`hub_get_context`, `hub_set_context`, `hub_search_tools`, `hub_call_tool`, `hub_get_skill`, …), with snake_case arguments: check instructions and skills of your own that name the old ones (`get_context`, `set_context`, `search_tools`, `call_tool`, `get_skill`, `request_access`, `whoami`).

## How

1. Back up the database, and keep the old secrets until it is done.
2. Stop agx hub.
3. Make the new secret: `openssl rand -base64 33`.
4. From a checkout of 0.3 with dependencies installed (`pnpm install`), run the script with the old secrets and the new one:

   ```sh
   AGX_HUB_DATABASE_URL=postgres://… \
   AGX_HUB_MASTER_KEY=<the old master key> \
   AGX_HUB_AUTH_SECRET=<the old auth secret> \
   AGX_HUB_SECRET=<the new secret> \
     node packages/hub-server/scripts/upgrade-0.3.ts
   ```

5. Start agx hub 0.3 with `AGX_HUB_SECRET` (and without the old two).
6. Create API tokens for the clients that used them, and point harnesses and agx at them. Harnesses signed in with OAuth go on as they were.

The script is [`scripts/upgrade-0.3.ts`](../../packages/hub-server/scripts/upgrade-0.3.ts) (the work is in [`Upgrade.ts`](../../packages/hub-server/scripts/Upgrade.ts)); `Upgrade.test.ts` runs it on a database of before 0.3 and checks it ends up with the schema of a new one, its rows kept and readable.
