# Development

Code conventions and the package layout are in [AGENTS.md](../../AGENTS.md). Commands run from the repository root.

## Checks

```sh
pnpm install
pnpm check                          # typecheck, lint, format, tests
```

Releases, nightlies and pull request previews, the image included: [Releasing](../development/releasing.md).

## Running locally

[compose.yaml](../../packages/hub-server/compose.yaml) runs PostgreSQL and a mock OpenID Connect provider ([mock-oauth2-server](https://github.com/navikt/mock-oauth2-server)), so signing in needs no real identity provider. Its `app` profile also runs agx hub itself; see the [Quick start](README.md#quick-start).

```sh
docker compose -f packages/hub-server/compose.yaml up -d   # or: podman compose …
cp packages/hub-server/.env.example packages/hub-server/.env   # then fill in AGX_HUB_MASTER_KEY and AGX_HUB_AUTH_SECRET
pnpm --filter @agx-hub/server start  # http://127.0.0.1:4380; migrates the database on start
pnpm --filter @agx-hub/web dev       # http://localhost:3000; proxies /api, /mcp, /oauth and /.well-known to the server
```

Open http://localhost:3000 and choose **Continue with Mock OIDC**. The mock's login page takes any username and the claims of the token; sign in as the bootstrap owner with:

```json
{ "email": "owner@example.com", "email_verified": true, "name": "Owner" }
```

In this setup `AGX_HUB_PUBLIC_URL` is the web dev server's origin (`http://localhost:3000` in `.env.example`), since it is the OAuth issuer, the passkey relying party and the origin the server accepts browser requests from. The dev server proxies to `http://127.0.0.1:4380`; set `AGX_HUB_DEV_PROXY_TARGET` in its environment for a server elsewhere.

After `pnpm --filter @agx-hub/web build`, the server also serves the app itself.

## Demo data

```sh
pnpm --filter @agx-hub/server demo:mcp   # demo upstream MCP server on 127.0.0.1:4390
pnpm --filter @agx-hub/server seed       # fills the database through AGX_HUB_PUBLIC_URL
```

- The demo server ([`demo-mcp-server.ts`](../../packages/hub-server/scripts/demo-mcp-server.ts)) serves a prompt, handbook resources, a `build_report` tool that reports progress, and `POST /demo/freeze`, which changes its tools and announces it.
- The seed ([`seed.ts`](../../packages/hub-server/scripts/seed.ts) lists its settings) signs in a few people through the mock provider. It creates members, teams, machines, an API token, MCP servers, a shared credential, instructions, a prompt, bundles, rules of every owner with each kind of condition, tagged machines, skills imported from [mattpocock/skills](https://github.com/mattpocock/skills), and some tool calls and approvals.
- The seed expects an organization without resources.
