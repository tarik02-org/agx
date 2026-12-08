---
"agx": minor
---

agx hub, the self-hosted server that gives every harness one MCP endpoint, now lives in the agx repository and is released with agx: every release, nightly and preview has the agx binaries and the hub's image, `ghcr.io/tarik02-org/agx-hub`, with one version for both. The hub's database migrations are squashed into one baseline; a database the hub already migrated keeps working as it is.
