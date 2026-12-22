# Skills

A skill is a directory with a `SKILL.md`. agx hub keeps skills in **skill sources** (Configuration → Skills) and serves them through **skill resources**. The data model (sources, locks, versions, manifests, blobs) is in [design.md § Skills](design.md#5-skills).

## Git sources

A Git source imports every skill directory of a repository. It is locked to a commit; its policy decides how the lock moves:

| Policy   | Moves                                        |
| -------- | -------------------------------------------- |
| `pinned` | never                                        |
| `branch` | to the tip of a branch                       |
| `semver` | to the highest tag matching a range (`^1.2`) |

- A background worker checks tracking sources every `AGX_HUB_SKILL_UPDATE_INTERVAL` and imports what moved.
- The source page keeps every import and rolls back to any of them.
- **Check now** on a pinned source records where its ref points now, so the source page shows when a pinned branch or tag moved, without moving the lock.
- Importing needs the `git` CLI on the server's `PATH` (the image includes it). Files and per-skill manifests live in the blob store ([configuration.md](configuration.md#blob-storage)).

## Private repositories

A private repository names a credential and is fetched over HTTP(S) only.

- **Shared credential**: the organization's or a team's, kind `bearer` or `headers`. A bearer token goes as HTTP Basic `x-access-token:<token>` (GitHub, GitLab, Gitea, Azure DevOps); headers go verbatim (Bitbucket's `x-token-auth`, say).
- **Personal Git credential**: fetches only for its owner's personal sources. A source fetched with one is always created personal; [design.md § Security notes](design.md#6-security-notes) explains why.
- The secret reaches `git` through its environment, never its arguments, and is redacted from its errors before they are logged or stored.

## Local sources

Local sources keep their skills in agx hub instead of a repository.

- Create a skill from the `SKILL.md` template, or fork any version of any source's skill into one, then edit its files in the browser.
- Every save is a version (author, optional message, files in the blob store), checked with the same `SKILL.md` rules as an import.
- History, comparing two versions and rolling back (a new version equal to an old one) work per skill.

### Forks

A fork remembers the version it came from and shows when the origin's served version of that skill changes, with the upstream diff and the fork's diff against it. Taking upstream files is a manual merge in the editor, and a save may record the upstream version as merged.

## Serving

Skill resources name a source and a skill. Importing a source makes a resource per skill, with the skill's name as its ID, or `<sourceId>-<name>` when that is taken.

Selected skills are served through:

- the MCP Skills extension: `skills/list`, `skills/get`, `skill://<name>/<path>` resources, `skill://index.json`;
- the `hub_list_skills`, `hub_get_skill` and `hub_get_skill_file` tools, for harnesses without it;
- a short index in the server instructions, unless it does not fit their budget ([harnesses.md](harnesses.md#server-instructions)).

Instructions that do not fit the server instructions are served as agx hub's own `instructions` skill; a selected skill served under that name is not served.

### Change notifications

The Skills extension defines no notification of its own; its SDK and clients use `notifications/resources/list_changed`, so agx hub sends that whenever the skills a session is served may have changed:

- a skill source imports a new version, or a local skill is created, saved, restored, forked or removed;
- a rule, bundle, resource, team, client or `hub_set_context` changes the selection, adding, removing or renaming skills.

With it, a 2026-07-28 listen stream that names `skill://` URIs in `resourceSubscriptions` gets `notifications/resources/updated` for them: `skill://index.json` on every such change, a skill's files when its source changes, and every skill's files when the selection changes. 2025-era clients get only `list_changed`, on their GET stream.

## Names and conflicts

Skills are addressed by name. Each skill resource serves its skill under its served name: the skill's own by default; otherwise its `SKILL.md` frontmatter is renamed to match.

When two selected resources serve different skills under one name, only one is served: the one a more specific rule turned on, then the older one. My setup and `hub_get_context` report the conflict as an issue.
