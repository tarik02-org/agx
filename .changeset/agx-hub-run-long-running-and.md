---
"agx": minor
---

agx hub: run long-running and approval-gated tool calls durably in the background, with `hub_call_start`, `hub_call_status`, `hub_call_wait`, `hub_call_list`, and Standard Webhooks-signed HTTPS `hub_call_watch` callbacks. Removes `AGX_HUB_APPROVAL_WAIT` (no alias) and replaces it with `AGX_HUB_BACKGROUND_AFTER`, lowering the default inline wait from 5 minutes to 45 seconds.
