# Changesets

Each pull request with a change users notice adds a changeset here: how much it raises the
version and a summary for the changelog. One version covers agx and agx hub, so the one
package a changeset names is `agx`:

```md
---
"agx": minor
---

Launch Gemini through agx.
```

`pnpm changeset --bump patch|minor|major --summary "…"` writes one. The version pull request
turns the pending changesets into the next version and its `CHANGELOG.md` entry; see
[Releasing](../docs/development/releasing.md).
