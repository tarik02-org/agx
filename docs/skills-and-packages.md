# Skills, instructions, and packages

- **Instructions** are text added to every session's system prompt, such as
  "Use pnpm, not npm." The agent follows them without being asked.
- **Skills** are folders with a `SKILL.md` describing a workflow, plus any
  scripts or references it needs. The agent loads one when it is relevant or
  when you invoke it.
- **Packages** are folders or Git repositories that provide skills,
  instructions, MCP servers, and bundles, installed and locked to a version.

## Instructions

```sh
agx instructions add ./AGENTS.md                       # from a file; ID "AGENTS"
agx instructions add --id pnpm --text 'Use pnpm, not npm.'
agx instructions list
```

In YAML:

```yaml
instructions:
  conventions:
    path: ./conventions.md
  pnpm:
    text: Use pnpm, not npm.
  team-rules:
    git: https://github.com/example/handbook.git
    path: agents/rules.md
  closing:
    text: Summarize what you changed at the end.
    order: 100
```

When several instructions apply, they are joined in order: broader scopes
first, then deeper directories, then harness selections, so specific guidance
comes last. `order` (default `0`) moves an entry earlier (lower) or later
(higher) regardless of where it was selected.

## Skills

```sh
agx skill add ./skills/deploy                         # a local folder
agx skill add anthropics/skills                       # pick from a GitHub repository
agx skill add anthropics/skills --skill pdf --skill docx
agx skill add https://git.example.com/team/skills.git --all
agx skill add owner/repo@v2/skills --skill review     # a ref and a subdirectory
```

`skill add` finds every `SKILL.md` in the source and asks which to add, unless
`--skill` or `--all` decides. A Git source becomes a [package](#packages) named
after the repository, or after its owner when the repository is just called
`skills` (`--package` picks another name). Its skills get IDs like
`anthropics/pdf`. `--ref` and `--path` set the branch, tag, or commit and the
subdirectory for full Git URLs.

agx fetches with your own git setup and never prompts for a password. For a
private repository, set up git credentials first (for GitHub over HTTPS, `gh
auth setup-git`), or use an SSH URL such as `git@github.com:owner/repo.git`.

To remove a skill again, use its ID; to remove a whole Git source, use the
package ID:

```sh
agx skill remove deploy
agx skill remove anthropics  # the package for anthropics/skills, with its lock entries
```

Removing a package also drops the rule entries that enable its skills, as
`skill add` and `use` write them, so it works right after `skill add`. Other
references, such as a bundle listing one of its skills, a rule's `remove` list,
or a harness selection, make `remove` refuse and list them; `--force` removes
those entries too. Removing a single skill refuses while rules or bundles still
use it, and `--force` works the same way.

In YAML, a skill comes from a folder, a folder in a Git repository, or is
written inline:

```yaml
skills:
  review:
    path: ~/skills/review
  strict-review:
    git: https://github.com/example/skills.git
    path: skills/strict-review
  deploy:
    description: Deploy this service and report the release URL.
    content: |
      Run `scripts/deploy.sh`, then follow `references/checklist.md`.
    files:
      scripts/deploy.sh:
        executable: true
        content: |
          #!/bin/sh
          set -eu
          make deploy
      references/checklist.md: { path: ./docs/release-checklist.md } # copied file
      assets/: { path: ./deploy-assets/ } # copied directory
```

For an inline skill, `description` is required and `content` is the body of
`SKILL.md`. Optional fields:

- `name`: the name harnesses show; defaults to the last part of the ID.
  Lowercase letters, digits, and hyphens, up to 64 characters.
- `frontmatter`: extra `SKILL.md` front matter, such as `allowed-tools: [Bash]`.
- `files`: other files in the skill, as `{content, executable}`, or `{path}` to
  copy a file (a directory when both the key and the path end in `/`).

Folder and Git skills take their name and description from their own
`SKILL.md`.

## Skills from MCP servers

An MCP server can serve skills itself, through the MCP Skills extension. Some
harnesses load these over their MCP connection; for the others, agx can fetch
them and deploy them like its own skills. Turn this on per server:

```yaml
mcp:
  hub:
    url: https://hub.example.com/mcp
    skills: true
```

or `agx mcp add hub https://hub.example.com/mcp --skills`. It is off by default,
since agx then connects to the server when a launch starts.

Each harness says how it gets these skills with `mcp_skills` in its
[definition](harnesses.md#harness-definitions), which definitions based on it
inherit:

| Value         | Meaning                                                          | Default for             |
| ------------- | ---------------------------------------------------------------- | ----------------------- |
| `native`      | the harness loads them over MCP itself; agx adds nothing         | Claude Code, ACP agents |
| `materialize` | agx fetches them and deploys them as native skills               | Codex, Pi, OpenCode     |
| `none`        | agx gives the harness none (a native loader still loads its own) |                         |

```yaml
harnesses:
  claude:
    mcp_skills: materialize # e.g. while Claude Code cannot reach the skills itself
  opencode:
    mcp_skills: native # with OpenCode's experimental mcp_skills flag on
```

Selecting a server with `skills: true` selects every skill it serves. Each has
the ID `<server>/<name>`, so scope rules, harness definitions and bundles add
and remove them like other skills, and `<server>/*` names all of them:

```yaml
scopes:
  - directory: ~/work/legacy
    remove:
      skills: [hub/deploy] # one skill
  - harnesses: [pi]
    remove:
      skills: [hub/*] # all of them, for Pi
```

Harnesses see a skill under its own name (`deploy`, not `hub/deploy`). A
configured skill with the same name wins, so you can keep a local `deploy`
while the server also serves one, and remove the local one once the server's
should take over. Of two servers serving the same name, the first by ID wins.

The daemon fetches a server's skills through the launch's own connection, so
the server's login and the directory's selection apply, and keeps them in its
cache. A server with [`context`](mcp.md#launch-context) may serve each
directory or harness other skills, so its skills are kept per context it is
sent, except the session: launches in one context share them. While a launch
uses the server, the daemon follows its change notifications and fetches its
skills again as they change; OpenCode picks them up at once, and other harnesses
at their next launch. Launches also refresh the cache in the background when it
is older than five minutes. Only a server never fetched before makes a launch
wait, for at most five seconds. A server that fails or needs a login does not
stop the launch: it gets the skills fetched last, if any. `agx explain` shows
each skill and why it is selected, removed or shadowed, `agx skill list` lists
the fetched skills, and `agx doctor` reports failed fetches; for a server with
`context`, these two read those of their directory, for launches of the harness
given with `--harness`, else of none.

Every file a skill lists is fetched and checked against its digest. A skill the
server generates on request (`resources: dynamic`) gets its `SKILL.md` only.
Fetched files are not executable.

## Packages

A package is a folder or Git repository of resources:

```yaml
packages:
  team:
    git: https://github.com/example/agent-resources.git
    ref: main
  local:
    path: ./local-resources

scopes:
  - directory: ~/work
    add:
      bundles: [team/defaults]
      skills: [team/review]
```

Everything a package defines is named with its ID as a prefix: `team/review`,
`team/defaults`. A package's MCP servers appear in harnesses as
`agx-team-<id>`.

A repository without a manifest is read as a plain collection of skills: every
folder containing a `SKILL.md` becomes a skill named after the folder. To
provide more, add `agx.package.yaml` at the package root:

```yaml
skills:
  review:
    path: skills/review
instructions:
  standards:
    path: standards.md
mcp:
  tracker:
    url: https://tracker.example.com/mcp
bundles:
  defaults:
    skills: [review]
    instructions: [standards]
packages:
  shared: # a dependency, named team/shared
    git: https://github.com/example/shared.git
```

A manifest can define skills, instructions, MCP servers, secrets, bundles, and
dependencies. It cannot add directory rules, fragments, or harnesses: the user
decides where a package's resources apply. Inside a manifest, references are
relative to the package (`shared/review` there is `team/shared/review` from
outside).

## Installing and locking

```sh
agx install            # fetch what is missing and write lockfiles
agx install --frozen   # install exactly what the lockfiles say; fail on any change
agx update             # move every Git package to the newest commit of its ref
agx update team        # just one
```

- `install` fetches packages and Git skills and instructions, then records the
  exact commit or content hash in the local configuration database for
  CLI/UI-managed sources, or in `agx.lock.json` next to the YAML overlay that
  declares them. Commit portable lockfiles along with YAML configuration.
- `install` hashes what it copies into the cache, and other commands trust an
  installed package without reading it again. `agx doctor` hashes installed
  packages again and names any cache entry that changed since.
- Claude Code and Pi launches read the selected skills and instructions from a
  copy in the cache, made once per distinct content and shared by every
  directory that selects the same; Codex gets skills from its native plugins
  and copies only instructions. The daemon deletes copies no launch used for 7
  days.
- Launching never fetches or updates anything. A missing package produces a
  warning with a hint to run `agx install`; the launch continues without that
  package's resources.
- `update` is the only command that moves a package to a newer commit. A Git
  skill or instructions file updates by kind and ID: `agx update
  skill:strict-review`.
- `--frozen` is for new machines and CI: it fails instead of changing a
  lockfile.

### Pinning without a lockfile

A source that names an exact version needs no lock entry:

```yaml
packages:
  team:
    git: https://github.com/example/agent-resources.git
    ref: 3f2c9e1a8b7d6c5e4f3a2b1c0d9e8f7a6b5c4d3e # a full commit
  vendored:
    path: ./vendor/resources
    hash: 2610e87326d59c6c9d74031fc4e5bbec8f87d9cf0f63cf89ee7373113a1cc88d # from the lockfile
```

A `path` inside `/nix/store` is pinned too, which suits configuration generated
by Nix. `update` leaves pinned sources alone.

## Seeing what applies

```sh
agx explain           # what this directory gets, and why
agx skill list        # every configured skill
agx instructions list
```
