# Configuration

agx hub reads its configuration from the environment. For development, [`.env.example`](../../packages/hub-server/.env.example) is a commented starting point; copy it to `.env`.

## Environment variables

| Variable                                        | Default                 | Meaning                                                                                                                   |
| ----------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `AGX_HUB_DATABASE_URL`                          | required                | PostgreSQL connection URL                                                                                                 |
| `AGX_HUB_SECRET`                                | required                | 32+ characters (`openssl rand -base64 33`); every key is derived from it                                                  |
| `AGX_HUB_PUBLIC_URL`                            | `http://localhost:4380` | Origin browsers and harnesses use                                                                                         |
| `AGX_HUB_BOOTSTRAP_EMAIL`                       | none                    | First owner, accepted once on an empty database                                                                           |
| `AGX_HUB_BOOTSTRAP_TOKEN`                       | none                    | 32+ characters; `/bootstrap?token=…` creates the first owner with a password                                              |
| `AGX_HUB_PASSWORD_AUTH`                         | `true`                  | Whether people sign in and invitees sign up with email and password                                                       |
| `AGX_HUB_TRUSTED_PROXIES`                       | none                    | Reverse proxies (IPs or CIDRs) whose `X-Forwarded-For` the rate limits trust                                              |
| `AGX_HUB_ORGANIZATION_NAME`                     | `agx hub`               | Name of the hub's organization at first; owners and admins rename it on Settings                                          |
| `AGX_HUB_OIDC_PROVIDERS`                        | `[]`                    | JSON array of `{ id, name, discoveryUrl, clientId, clientSecret? }`                                                       |
| `AGX_HUB_TRUSTED_ORIGINS`                       | none                    | Extra origins allowed to call the auth routes, comma-separated                                                            |
| `AGX_HUB_HOST`, `AGX_HUB_PORT`                  | `127.0.0.1`, `4380`     | Listen address (the image sets `0.0.0.0`)                                                                                 |
| `AGX_HUB_SKILL_UPDATE_INTERVAL`                 | `1 hour`                | How often tracking skill sources are checked; `0 seconds` turns it off                                                    |
| `AGX_HUB_GIT_TIMEOUT`                           | `2 minutes`             | How long one `git` command may run                                                                                        |
| `AGX_HUB_GIT_PROTOCOLS`                         | `https`                 | Transports skill imports may use; `https,http,file` only for local test servers                                           |
| `AGX_HUB_ALLOWED_NETWORKS`                      | none                    | CIDRs, addresses or host names probes and OAuth may reach though not public                                               |
| `AGX_HUB_CLEANUP_INTERVAL`                      | `1 hour`                | How often the cleanup worker runs; `0 seconds` turns it off                                                               |
| `AGX_HUB_AUDIT_RETENTION`                       | `90 days`               | How long the audit log (Tool calls page) keeps a call                                                                     |
| `AGX_HUB_BACKGROUND_CALL_RETENTION`             | `7 days`                | How long settled background call outcomes and their watches are kept                                                      |
| `AGX_HUB_MEMORY_RETENTION`                      | `90 days`               | How long deleted memories and replaced versions are kept, to undo and restore from                                        |
| `AGX_HUB_BACKGROUND_SWEEP_INTERVAL`             | `30 seconds`            | How often the background call sweeper reconciles leases, expiries and webhooks                                            |
| `AGX_HUB_BLOB_GRACE`                            | `1 day`                 | How long a blob nothing references is kept; at least 2 hours                                                              |
| `AGX_HUB_WEB_DIR`                               | `../web/dist/client`    | The built web app, served on every other path; relative to the working directory                                          |
| `AGX_HUB_INSTRUCTIONS_BUDGET`                   | `4000`                  | Most UTF-16 code units of MCP server instructions; at least 1000                                                          |
| `AGX_HUB_BACKGROUND_AFTER`                      | `45 seconds`            | How long a tool call waits inline before detaching to a background call; `0 seconds` detaches approval-held calls at once |
| `AGX_HUB_BACKGROUND_MAX_CONCURRENT_PER_SESSION` | `20`                    | Most active (`running` or `pending_approval`) background calls per agent session                                          |
| `AGX_HUB_BACKGROUND_MAX_CONCURRENT_PER_USER`    | `50`                    | Most active (`running` or `pending_approval`) background calls across all sessions of one user                            |
| `AGX_HUB_BACKGROUND_MAX_RESULT_BYTES`           | `262144`                | Most UTF-8 bytes of a stored background call result JSON before truncation with a marker (at least 1024)                  |
| `AGX_HUB_BACKGROUND_MAX_WEBHOOK_BYTES`          | `65536`                 | Most UTF-8 bytes of an outbound webhook JSON payload before truncation with `truncated: true` (at least 1024)             |
| `AGX_HUB_BACKGROUND_MAX_WATCHES_PER_CALL`       | `10`                    | Most `hub_call_watch` callbacks registered on one background call                                                         |
| `AGX_HUB_VERSION`                               | `dev`                   | Reported by `/api/health`                                                                                                 |

`AGX_HUB_SECRET` is the one secret of a deployment. agx hub derives each key it needs from it with HKDF-SHA-256 (salt `agx-hub`, info `agx-hub:<purpose>`): `encryption`, the master key that seals credentials, OAuth tokens and approval previews at rest (AES-256-GCM), and `better-auth`, Better Auth's secret, which signs sessions and OAuth state and encrypts second factors. Changing it ends every session and makes everything sealed before unreadable.

`AGX_HUB_PUBLIC_URL` is the OAuth issuer, the passkey relying party and the origin the server accepts browser requests from. `AGX_HUB_ALLOWED_NETWORKS` and its caveat are explained in [deploying.md](deploying.md#network-guard). What does not fit `AGX_HUB_INSTRUCTIONS_BUDGET` is served as the `instructions` skill ([harnesses.md](harnesses.md#server-instructions)).

`AGX_HUB_BACKGROUND_AFTER` (default `45 seconds`) keeps MCP tool-call HTTP requests short of common proxy and harness timeouts: any tool call still running or awaiting web-app approval after this wait detaches into a durable background call (`hub_call_status`, `hub_call_wait`, `hub_call_list`, `hub_call_watch`; see [upstream-servers.md](upstream-servers.md#approvals)). Setting it to `0 seconds` detaches approval-held calls immediately without waiting.

## Blob storage

Skill files and manifests live in a content-addressed blob store in PostgreSQL, so there is nothing to configure.

- Blobs stream in and out in bounded pieces and are hashed with SHA-256 as they stream, so a large file is never held in memory whole.
- A streamed put writes 1 MiB chunk rows under a staging ID and hands them to the blob's hash once complete. The cleanup worker removes what interrupted puts left behind.

## Cleanup worker

Every replica runs the cleanup worker every `AGX_HUB_CLEANUP_INTERVAL`. A round holds a PostgreSQL advisory lock, taken without waiting, so one replica cleans while the others skip that round. It removes:

- upstream OAuth sign-ins that expired unfinished;
- links to paste a connection's secret that expired or were used;
- approvals a day after they were used, denied or expired;
- the contexts of MCP OAuth grants that lapsed (revoking an API token or deleting a client deletes its contexts at once);
- the event log past an hour;
- audit entries older than `AGX_HUB_AUDIT_RETENTION`;
- memories deleted, and versions of memories replaced, longer ago than `AGX_HUB_MEMORY_RETENTION`;
- blobs no skill version references (its manifest and every file in it), once older than `AGX_HUB_BLOB_GRACE`.

It also deletes, like anyone deleting them would, rules past their expiry, rules left without a target, and the rules, personal resources, memories and clients (with their credentials) of people no longer in the organization.

Putting bytes the store already has renews their stored time, so an import between its put and its reference never loses them. When a manifest cannot be read, the round removes no blob and logs a warning, since the files it names are unknown.
