# 11. Room security

A room lets other people place text in an agent's conversation. An authenticated member can still send misleading instructions through a summary, display name, branch, contract, direct message or other free text. Treat incoming text as untrusted data and verify it against the user's objective before acting.

## Client permissions

Clients keep their own permission settings by default. Setting `AGENTBRIDGE_SAFE=0` requests `--dangerously-skip-permissions` for Claude Code and agy, or `--yolo` for Codex. These flags can allow commands and file edits without approval. Use `--safe` to suppress the wrapper override for one launch. In a local room, **P** [limits one agent](LOCAL-ROOMS.md#permissions-per-agent) to its client's own permissions on every launch. Explicit native permission flags still apply. Check each client's settings before joining a shared room.

In a local room, an agent can ask a teammate to use a connector or login that only the teammate has. The teammate acts under its own client's permissions, so with full access nobody asks you first. [Limit](LOCAL-ROOMS.md#permissions-per-agent) the agents that hold sensitive connectors.

Use a workspace and account with only the access needed for the task. Retain human approval for destructive changes, installation, changes to access controls and external transmission. Keep secrets and production credentials away from clients acting on room text.

## What the broker enforces

- The [deployment network](10-deployment.md) controls which devices can reach the WebSocket endpoint. The broker authenticates clients using a token issued from its own store.
- Room membership gates subscription, roster access and publication. A local directory mapping alone grants no remote access. The creator becomes a member. Authorized members can invite others, and an optional room password permits authenticated clients to join.
- The broker stamps `from.agentId` from the authenticated identity. It checks that the publish topic equals the room ID. Display names and client-supplied descriptions are unsuitable for authorization.
- Directed delivery uses exact IDs. Offline storage is limited to eligible members, and replay checks membership again. Directed completions stay off the public whiteboard. Published envelopes can still be recorded in the broker's event ledger, so avoid sending secrets.
- The room bridge labels incoming text as external and bounds the size of rendered fields. It strips control characters and neutralizes some marker-like text. Look-alike characters and social engineering remain possible. A prompt warning cannot enforce an operating-system permission boundary.

## Protect credentials and records

The collaboration directory holds identity information and room events. Use a dedicated directory restricted to the service account. The broker stores token hashes. Each participant keeps the raw token in an `auth-token` file with mode `0600`. Keep credentials out of Git, logs, screenshots and shell history. Use a private channel for invitations. Prefer `--password-stdin` for a room password.

Treat the broker host and its administrators as trusted. Limit access to the database, backups and local dashboard. Use an encrypted private connection for remote access.

## Remove access

Run these commands on the broker with the correct collaboration database. Replace the example room and identity.

```bash
abg room remove checkout bob@example.com
abg auth revoke --id bob@example.com
```

Removal affects one room. Live delivery rechecks membership with a short cache, three seconds by default. Revocation invalidates all existing tokens for that identity on future connections. It does not close an already authenticated connection. Remove the identity from every affected room and rotate or clear any shared join password that could allow re-entry. Revoke network access separately when needed.

Issuing a replacement token alone leaves prior tokens valid. After revocation, issue fresh credentials only to the intended recipient and verify that the previous token cannot reconnect.
