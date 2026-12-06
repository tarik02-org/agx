# 0001. Configure with a root file, fragments, and additive directory scopes

Status: accepted.

## Context

A developer's agent setup has parts with different owners and lifetimes: personal defaults,
work tools, machine-local paths, files a tool such as Home Manager generates, packages from
other people. What a harness gets should depend on where it runs, without a configuration file
inside each project, and the result must be explainable ("why does this directory have that
server?").

## Decision

**Root file and fragments.** The root configuration (`agx.yaml` in the XDG config directory,
`AGX_CONFIG`, or `--config`) holds only `fragments` and `daemon` settings. A missing root reads
as `fragments: [agx.d/*.yaml]`; nothing is written on read. Fragment entries are paths or globs
relative to the root's own path (`~` allowed); a glob may match nothing and loads in path order,
and a file matched twice loads once. Fragments hold definitions and rules and cannot list
fragments or set daemon settings, so there are no import cycles and no question of where a new
definition goes.

**Definitions by ID.** Fragments define `skills`, `instructions`, `mcp`, `secrets`, `bundles`,
`packages`, and `harnesses` by ID. Redefining an ID is an error unless the later definition
sets `override: true`. Selection lists also accept inline definitions (a mapping with `id`) and
paths (a string starting with `.`, `/`, or `~`); inline IDs share the top-level ID space and can
never be overridden, so a reference never silently changes meaning.

**Scopes compose.** `scopes` is a list of rules with an optional `directory`, an optional
`harnesses` filter (matching a definition or any of its bases), optional `tags`, and `add` and
`remove` lists. Resolution for a directory and harness:

1. Rules without a directory apply first, then directory rules from shallow to deep; rules at
   the same depth keep their order (local rules, then fragments in load order).
2. Each rule applies its `add`, with bundles expanded, then its `remove`. The last change to a
   resource wins, so a deeper rule can drop one item of an inherited bundle and a still deeper
   one can add it back.
3. Harness definitions' own `add` and `remove` apply last, from the built-in down the base chain.

Every inclusion and removal keeps its source location; `agx explain` shows them. Instructions
concatenate in that resolution order, after sorting by an optional integer `order`.

**Snapshots.** Resolving a directory and harness yields a snapshot whose ID fingerprints the
merged configuration, directory, harness, platform, and the content hashes of selected skills
and instructions, never an injected value.

## Consequences

- Shared and generated configuration lives in separate fragments; the root can be a two-line
  file or a link into the Nix store.
- Validation rejects definition keys in the root with a hint to move them into a fragment.
- No configuration inside projects: a repository cannot change what an agent gets.
- `explain` and `resolve` take a harness, since harness rules and filters change the result.

## Alternatives rejected

- **Profiles or environments chosen per directory:** they duplicate shared selections and
  cannot inherit.
- **Generic deep merging of maps:** cannot express removal or provenance.
- **Nested imports from any file:** cycles, and fragments that are both lists and definitions;
  the root's globs cover the use cases.
- **Definitions in the root file:** keeps the question of where commands and generators write.
- **Project-local configuration files:** the repository would decide what the user's agent gets.
