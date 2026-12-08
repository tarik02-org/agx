---
"agx": minor
---

agx hub, the self-hosted server that gives every harness one MCP endpoint, now lives in the agx repository and is released with agx: every release, nightly and preview has the agx binaries and the hub's image, `ghcr.io/tarik02-org/agx-hub`, with one version for both. This release breaks the hub's schema, API, MCP tools and configuration: machines are clients, the hub's own tools are `hub_*` with snake_case arguments, one `AGX_HUB_SECRET` replaces the master key and auth secret, and API tokens start `agxh_`. A database of an earlier hub is upgraded once with `packages/hub-server/scripts/upgrade-0.3.ts` (docs/hub/upgrading-0.3.md).
