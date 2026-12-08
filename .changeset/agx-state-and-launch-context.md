---
"agx": major
---

The state database starts over from one squashed schema: a `state.db` of agx 0.2 is refused with a message naming the file. Export local configuration with the earlier agx (`agx config export`), then move the file away; logins and stored secrets must be set again. MCP launch context renames `context.session` to `context.launch`, sent as `X-Agx-Launch`; `X-Agx-Harness` carries `claude-code` for Claude Code, and `X-Agx-Harness-Name` becomes `X-Agx-Harness-Definition`. The built-in `agx` server's `update_configuration` takes `add_package`, and `get_resource` returns a skill with snake_case keys.
