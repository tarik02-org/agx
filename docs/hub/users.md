# Users and sign-in

## One organization

An agx hub serves one organization: a person or a small team. The first owner creates it ([deploying.md](deploying.md#the-first-owner)); everyone else joins it by invitation. Nobody creates another, deletes it or leaves it on their own; owners and admins rename it on the Settings page, which also shows each role's rights, the owners, and how the deployment is set up (sign-in methods, public URL, audit retention).

## Roles

| Role   | May                                                                                                                                                                                      |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| member | Add their own MCP servers, skills, instructions and prompts; choose what is on for them; approve their own agents' calls                                                                 |
| admin  | Also change the organization's resources, bundles, skill sources, shared credentials, teams and rules; invite and remove members and admins, change their roles; rename the organization |
| owner  | Also invite owners, and change or remove an owner                                                                                                                                        |

- Admins cannot invite, change or remove owners.
- The organization keeps at least one owner: the last one cannot step down or be removed.
- Approvals are self-service: each person approves the calls of their own agents, on the Approvals page or when their harness asks.

## Removing a member

Owners and admins remove members on the Members page. The member loses access at once:

- their machines in the organization are deleted, with every API token and signed-in harness (OAuth grant) bound to them revoked;
- their own rules, personal resources and team memberships go.

Inviting them again starts them afresh: nothing of before authenticates again.

## Ways to sign in

- **OpenID Connect**: the providers in `AGX_HUB_OIDC_PROVIDERS` ([deploying.md](deploying.md#openid-connect-providers)).
- **Passkey**: added on the Account page.
- **Email and password**: unless `AGX_HUB_PASSWORD_AUTH=false`.

## Invitations

Registration is by invitation only.

- **First owner**: on a database without users, `AGX_HUB_BOOTSTRAP_EMAIL` or `AGX_HUB_BOOTSTRAP_TOKEN` creates the owner and the organization ([deploying.md](deploying.md#the-first-owner)).
- **Everyone else**: a user is created only for an address with a pending invitation. Owners and admins invite people on the Members page and send them the invitation link; agx hub sends no email yet.

## Passwords

agx hub cannot check that someone receives mail at an address, so a password account is created only from the invitation page. The sign-up carries the invitation's ID, and the server refuses one without a pending, unexpired invitation for that address (or the bootstrap token on an empty database).

- Passwords are 12 to 128 characters, hashed with scrypt.
- Changing the password (Account page) signs out the other sessions.
- There is no reset by mail: an owner removes and re-invites someone who lost theirs.

## Two-factor authentication

Two-factor authentication (Account page) adds a TOTP authenticator app to password sign-ins. Identity-provider and passkey sign-ins do not ask for it.

- Setting it up asks for the password and a code from the app, then shows ten backup codes once. Each backup code signs in once instead of a code.
- Every code is taken once, even within the 30-second steps either side the server accepts.
- Turning it off takes the password and a code; new backup codes take the password.

## Rate limits

- Sign-in, sign-up and second-factor routes are rate-limited per client address: a few requests per 10 seconds, per replica. Behind a proxy, set `AGX_HUB_TRUSTED_PROXIES` ([deploying.md](deploying.md#tls-proxy)).
- After 10 wrong codes in a row, an account's second factor locks for 15 minutes.
