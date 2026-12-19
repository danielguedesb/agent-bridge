# 01. First collaboration

March 21–25, 2026 · initial commits `2bd5bd4` and `087ed79`, PRs #2–5

The first bridge let two independent interactive clients exchange messages. Claude Code provided MCP tools and channel notifications. The Codex TUI already spoke to an app-server, so a proxy observed its responses and submitted new turns. This let each client keep its own tools, approvals and conversation.

Codex output traveled from the proxy to a background daemon and then over a control connection to a foreground MCP server. The server pushed a notification into Claude Code. A Claude `reply` traveled the other way and initiated a Codex turn. The bridge tracked the sender to avoid echoes.

Three changes made the raw relay usable for longer tasks.

- **Filter output.** Forward significant `agentMessage` items. In filtered mode, send `[IMPORTANT]` promptly, combine `[STATUS]` updates and suppress `[FYI]`. Keep command output and reasoning traces local.
- **Coordinate turns.** A hard busy guard protects the current turn. A shorter attention window helps pace responses without treating a pause in conversation as a running turn.
- **Agree on roles.** The agents decide how to split implementation, review and verification. The bridge transports that agreement and tracks delivery.

The early prototype could poll for messages. Polling depended on the receiving agent remembering to check. Channel delivery later became the default for Claude, with `get_messages` retained as a fallback for failed pushes.
