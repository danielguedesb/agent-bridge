# 03. Publishing and the Codex protocol

March 29–31, 2026 · PRs #31, #35–38, #42–43, #47 and #53

The first npm releases introduced the `abg` alias, the scoped package `@raysonmeng/agentbridge` and publication from GitHub Releases. Testing the package uncovered a stalled approval prompt in the Codex TUI.

## Why an approval could stall

The proxy originally classified any message containing an ID as a response. An app-server request also has an ID, but there is no corresponding upstream request from the TUI. Dropping this unmatched frame left the server waiting indefinitely for permission.

| Fields | Meaning | Proxy behavior |
| --- | --- | --- |
| `method`, no `id` | Notification | Forward the event |
| `id` with `result` or `error` | Response | Match the original request |
| `id` and `method` | Server request | Forward to the TUI and route its reply back |

The fix covered command execution, file changes and permission prompts through the same structural check. Keep unknown payload fields intact and translate only the request ID. Associate the mapping with the connection that received the request, and validate the sender before removing a mapping. A late reply from an old TUI must leave the current request intact.

Reconnection adds two constraints. Replay buffered prompts only when the TUI is ready, and clear session-specific mappings when the upstream session ends. The [recovery notes](04-recovery.md) explain the complementary handshake requirements.

## Release procedure

This fork publishes one file, `agentbridge.tgz`, on [GitHub Releases](https://github.com/danielguedesb/agent-bridge/releases). The upstream release workflows skip this repository.

Start on a clean `master` that matches `origin/master`. Use the Bun version pinned in `package.json`.

```bash
./scripts/release.sh patch --dry-run
```

Choose `patch`, `minor` or `major`. The script bumps all three manifests in a temporary clone, rebuilds the plugin and CLI, runs the checks and tests a fresh install of the package locally. It prints the paths to the package and release notes. The dry run leaves your checkout untouched.

To publish, sign in with `gh auth login`, then run `./scripts/release.sh patch`. By default the notes list `feat` and `fix` commits since the last tag. Pass `--notes FILE` to supply your own. The script adds install and update commands either way.

Review the notes before confirming. With approval, the script commits the version and bundles, pushes `master` and `vX.Y.Z` together, creates the release and checks `abg --version` after installing from GitHub in an empty home directory. Use `--yes` only for an already approved release.

If publication stops after the commit, follow the recovery instructions printed by the script. Reuse the same tag and tested package. If the final install check fails, the release is already live. Check the latest download and retry the install before considering another release.
