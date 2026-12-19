# 02. Runtime, CLI and plugin packaging

March 25–27, 2026 · commits `a24cbaa`, `579d9a6`, `bbff261` and `782ee52`

The MCP server exits when its client closes. Keeping the Codex proxy in that same process would interrupt ongoing work each time Claude restarted. The original implementation split the lifetimes.

- [bridge.ts](../src/bridge.ts) serves MCP over stdio. It attaches to a local daemon and retries a lost control connection with backoff.
- [daemon.ts](../src/daemon.ts) owns the proxy, thread state and routing. A resumed frontend can attach without reinitializing every client.

The CLI and plugin need to locate the same daemon. [State directory resolution](../src/state-dir.ts) separates machine state from project files. [Project configuration](../src/config-service.ts) handles `.agentbridge/config.json`. [Lifecycle management](../src/daemon-lifecycle.ts) centralizes startup locking, readiness, discovery and shutdown. An explicit stop leaves a sentinel so a reconnect cannot silently restart the daemon.

The first CLI commands were `init`, `claude`, `codex` and `kill`. The plugin manifest points to an MCP server that can locate the bundled daemon independently of the current directory. The [bundle decision](adr-bundle-in-git.md) explains why the runtime artifacts ship in Git.

The initial packaging changes were reverted for re-review and landed with process-level tests. The important checks exercise installation, startup, reconnection and shutdown across process boundaries.
