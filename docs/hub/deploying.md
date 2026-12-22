# Deploying

One image serves the API, the MCP endpoint and the web app. It needs PostgreSQL. An OpenID Connect provider is optional: without one, people sign in with passwords and passkeys.

Every variable is listed in [configuration.md](configuration.md).

## Run the image

Releases are published as `ghcr.io/tarik02-org/agx-hub:<version>` (also `:<major>.<minor>` and `:latest`) for `linux/amd64` and `linux/arm64`; [Releasing](../development/releasing.md) lists the tags. To build one instead, from the repository root: `docker build -f packages/hub-server/Dockerfile -t agx-hub --build-arg AGX_HUB_VERSION=0.3.0 .`.

```sh
docker run -d -p 4380:4380 \
  -e AGX_HUB_DATABASE_URL=postgres://agx_hub:…@db:5432/agx_hub \
  -e AGX_HUB_SECRET=… \
  -e AGX_HUB_PUBLIC_URL=https://agx-hub.example.com \
  -e AGX_HUB_BOOTSTRAP_EMAIL=you@example.com -e AGX_HUB_ORGANIZATION_NAME=Acme \
  -e AGX_HUB_OIDC_PROVIDERS='[{"id":"google","name":"Google","discoveryUrl":"https://accounts.google.com/.well-known/openid-configuration","clientId":"…","clientSecret":"…"}]' \
  ghcr.io/tarik02-org/agx-hub:0.3.0
```

- The server migrates the database on start and listens on `0.0.0.0:4380`. A migration creates the extension `pg_trgm`, which comes with PostgreSQL: the database user must own the database or have `CREATE` on it, or an administrator creates the extension first.
- Health is at `/api/health`; the image's healthcheck uses it, and it reports `AGX_HUB_VERSION`.
- The image includes `git` for skill imports and runs as the unprivileged `node` user.
- The OpenAPI document is at `/api/openapi.json`.

## TLS proxy

Put agx hub behind a TLS proxy at `AGX_HUB_PUBLIC_URL`. Name that proxy in `AGX_HUB_TRUSTED_PROXIES` (IPs or CIDRs), so the sign-in rate limits count requests by the caller's address from `X-Forwarded-For`.

## The first owner

- **With an identity provider**: set `AGX_HUB_BOOTSTRAP_EMAIL`. On a database without users, that address is accepted once and becomes the owner of the hub's one organization, named `AGX_HUB_ORGANIZATION_NAME`.
- **Without one**: set `AGX_HUB_BOOTSTRAP_TOKEN` (`openssl rand -base64 33`) and open `<AGX_HUB_PUBLIC_URL>/bootstrap?token=<token>` once to create the first owner with a password. With `AGX_HUB_BOOTSTRAP_EMAIL` set too, the token creates only that address.

The bootstrap page works only while the database has no users; the token can be removed afterwards. Everyone else joins by invitation ([users.md](users.md)).

## OpenID Connect providers

Register `<AGX_HUB_PUBLIC_URL>/api/auth/callback/<id>` as each provider's callback URL, where `<id>` is its `id` in `AGX_HUB_OIDC_PROVIDERS`.

## Keep the secret safe

Every key agx hub uses is derived from `AGX_HUB_SECRET`: the one that decrypts every stored credential, OAuth token and approval preview, and the one that signs sessions and encrypts second factors. Back it up apart from the database; losing it loses what it encrypts, and leaking it exposes them. See [design.md § Security notes](design.md#6-security-notes).

## Network guard

Probing an MCP server and OAuth (discovery, registration, tokens, revocation) refuse loopback, private, link-local and reserved addresses: the URL's host and every address its name resolves to, on every redirect.

`AGX_HUB_ALLOWED_NETWORKS` lists exceptions, comma-separated:

- a network or address (`10.20.0.0/16`, `192.168.1.5`) for upstream servers on agx hub's own network;
- a host name (`mcp.internal.example`), allowed whatever it resolves to.

> **Fake-IP DNS.** On a host whose DNS proxy answers public names with addresses in `198.18.0.0/15` and connects to the real destination itself, allowing that range lets every name through, internal ones included: the proxy, not agx hub, picks where a connection goes. List host names instead.
