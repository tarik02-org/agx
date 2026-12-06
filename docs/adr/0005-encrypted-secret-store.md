# 0005. Keep stored secrets encrypted under one keychain key

Status: accepted.

## Context

agx stores two kinds of credentials: values set with `agx secret set` for `keychain` secrets,
and OAuth credentials, whose refresh tokens rotate on every refresh. Keeping each as its own
OS keychain item failed in three ways:

- **Size.** Windows Credential Manager refuses values over 2560 bytes; an OAuth credential that
  grew past that could not be saved, and its rotated refresh token was lost on restart.
- **Prompts.** macOS asks once per item whenever the agx binary changes (every Nix rebuild),
  and Linux asks the Secret Service on every use.
- **Consistency.** Two writers of one item had no lock, so one could overwrite a refresh token
  the other had just rotated.

## Decision

Stored secrets live in the `secrets` table of the state database (`<state>/state.db`). Each
value is sealed with AES-256-GCM under one 256-bit key, with the record's key as additional
authenticated data, so a ciphertext cannot be moved to another record.

The OS keychain holds only that key: the item `master-key` of service `agx`. The daemon asks
the keychain for it on the first use of a secret and keeps it in memory. A store that holds
nothing yet creates the key. Every state directory uses the same item.

SQLite transactions serialise updates. Within the daemon, a mutex per credential serialises
refreshes, logins, and logouts, and a refreshed credential the store failed to take is kept in
memory and written again on later uses.

Nothing is ever stored in plaintext:

- **No keychain:** secrets cannot be stored or read; agx says how to unlock the keychain.
- **Lost key:** records whose key the keychain no longer has cannot be read. agx says so, and
  `agx secret logout --all` removes them so the user can store or log in again.

## Consequences

- One keychain item protects every stored secret. Any process that can read it can read them
  all, which is the same boundary in practice: the daemon holds decrypted values anyway, and an
  unlocked keychain is open to the user's processes.
- One prompt per binary change instead of one per item, and no size limit.
- `state.db` can be backed up or inspected without exposing values; restoring it on another
  machine needs the key too.
- Values set before this store existed (as individual keychain items) are not read.

## Alternatives rejected

- **One keychain item per secret:** the size limit, the prompts, and the race above.
- **Splitting long values across several items:** keeps a prompt per item and the race.
- **A key derived from a passphrase:** the daemon must start without a person present.
- **A plaintext fallback when no keychain is available:** it would silently weaken every
  installation that lacks one.
