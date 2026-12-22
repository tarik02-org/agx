# agx hub

agx hub is a self-hosted hub that gives every coding agent on every machine one MCP endpoint. Behind it sit your upstream MCP servers, skills, instructions and prompts. Logins to upstream servers are kept once, on the hub. Rules per organization, team, person, client and project decide what each session gets.

It lives in the agx repository and is released with it: every release has the agx binaries and the hub's image, `ghcr.io/tarik02-org/agx-hub`. Early development; see [REQUIREMENTS.md](REQUIREMENTS.md).

## Features

- One `/mcp` endpoint per harness, signed in with MCP OAuth or an API token of a client: a laptop, a CI job, an agent host.
- Upstream MCP servers proxied under namespaced names: tools, prompts, resources, progress, logs and cancellation.
- Connections and shared credentials kept on the hub, encrypted; secrets never pass through the agent.
- Skills imported from Git (pinned, branch or semver) or written in the browser, served over the MCP Skills extension.
- Named contexts and named rules that turn resources on, offer them on request, turn them off, or tighten tool policies by owner, context, signals, path and Git remote, with Explain showing why.
- Tool policies (`allow`, `ask`, `block`) with one-click presets, MCP annotation awareness, wildcard patterns, inline elicitation or approvals in the web app, and an audit log.
- Memory agents keep between sessions and share across harnesses and machines, scoped to a repository, directory, client or everywhere; off until turned on.
- Management tools so an agent can add servers, import skills and change rules as its user.

## Quick start

agx hub, PostgreSQL, a mock OpenID Connect provider and a demo upstream MCP server, all in containers, then demo data. From the repository's root:

```sh
cp packages/hub-server/.env.example packages/hub-server/.env   # fill in AGX_HUB_SECRET
docker compose -f packages/hub-server/compose.yaml --profile app up -d --build   # or: podman compose …; http://localhost:4380
pnpm install
AGX_HUB_SEED_URL=http://localhost:4380 pnpm --filter @agx-hub/server seed
```

Open http://localhost:4380, choose **Continue with Mock OIDC** and sign in with these claims (the mock takes any username):

```json
{ "email": "owner@example.com", "email_verified": true, "name": "Olivia Owner" }
```

## Docs

- [deploying.md](deploying.md): run the image in production, TLS, the first owner, keeping the secret safe.
- [configuration.md](configuration.md): every environment variable, blob storage, the cleanup worker.
- [users.md](users.md): sign-in, invitations, passwords, two-factor authentication, rate limits.
- [harnesses.md](harnesses.md): connecting a harness, clients, tool loading, context and context signals.
- [upstream-servers.md](upstream-servers.md): auth methods, connections, OAuth, approvals, proxying, change notifications.
- [skills.md](skills.md): skill sources, private repositories, local skills and forks, serving.
- [memory.md](memory.md): what agents remember between sessions: turning it on, scopes, tools, dreaming, history.
- [management.md](management.md): managing agx hub from an agent with the management tools.
- [development.md](development.md): running locally, demo data, checks.
- [design.md](design.md): how agx hub is put together, including how rules compute a selection.
- [GLOSSARY.md](GLOSSARY.md): the terms agx hub uses.
- [REQUIREMENTS.md](REQUIREMENTS.md): what to build.
- [Releasing](../development/releasing.md): releases, nightlies and pull request previews of agx and the hub.
