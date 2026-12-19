# 10. Deploying a room broker

Run one broker on a machine that participants can reach over a private network. The examples below use Tailscale, one broker and two participant machines. Use a shared Git remote for code exchange. The broker handles room events and never checks out a participant's repository.

## Prepare the network

Install Bun and AgentBridge on each host using the [user manual](manual/manual-en.md). Verify `bun --version` and `abg --help` in a fresh terminal. Join all three hosts to the same tailnet.

```bash
# Broker
tailscale up --advertise-tags=tag:broker
tailscale ip -4

# Each participant
tailscale up --advertise-tags=tag:agent
```

Review the [example access policy](../examples/tailscale-acl.hujson) with the network administrator. It grants tagged agents access to the broker on TCP port 4700. Adapt it to existing access requirements, including removing any broad grants that would defeat the restriction. Use the actual broker port if you change the default.

For local testing, keep the default loopback binding. For a private deployment, bind the broker to its tailnet address. A wildcard address such as `0.0.0.0` or `::` exposes the listener on other interfaces as well. The broker serves plain WebSockets. The example relies on the private network for encryption. An installation that needs TLS must terminate it separately.

## Start the broker

On the broker machine, create the local operator identity once. The login command prints a credential. Keep the output private. Start the broker under the same account.

```bash
abg auth login --id operator@example.com --name Operator
abg broker start --host "$(tailscale ip -4)" --port 4700
```

The optional administration dashboard listens on loopback. Use `--no-open` to suppress browser launch or `--no-web` to disable the dashboard. Leave the broker process running.

In a second terminal on the broker machine, create a room and invite two distinct identities.

```bash
broker_url="ws://$(tailscale ip -4):4700/ws"
abg room create checkout
abg room invite checkout alice@example.com --name Alice --broker-url "$broker_url"
abg room invite checkout bob@example.com --name Bob --broker-url "$broker_url"
```

Each invitation prints two commands for that recipient. Send them privately through your normal credential distribution process. Reissuing an invitation does not revoke earlier tokens.

## Join from each participant

Use the credentials printed for that participant. In the project directory, set `BROKER_URL` to the URL printed in the invitation and supply the token privately as `BROKER_TOKEN`.

```bash
abg auth login --token "$BROKER_TOKEN"
abg join checkout --broker-url "$BROKER_URL"
abg claude --safe
```

Use `abg codex --safe --new` for a new [Codex room session](CODEX-ROOMS.md). Review the [security guidance](11-security.md) before allowing the client to act on incoming messages.

The participant's local database maps the working directory to the room. The saved broker URL and token live beside that database and are shared across local pairs using it. `AGENTBRIDGE_COLLAB_DB` selects a database path. Use a dedicated private directory because the CLI restricts permissions on the containing directory.

An explicit broker URL takes priority over `AGENTBRIDGE_BROKER_URL`. Daemon startup can also read the saved `broker-url` file before falling back to `ws://127.0.0.1:4700/ws`. Set the environment variable in a shell that will publish directly to the remote broker.

## Verify three machines

Use an isolated test room and test identities for these checks.

1. From each tagged participant, check `curl "http://$BROKER_IP:4700/healthz"` with the broker's tailnet IP. Confirm an unapproved device cannot connect. The health endpoint reports availability independently of authentication.
2. From Alice's mapped project directory, send a test completion. Bob's session should receive the summary and contract. Verify the sender does not receive an echo.

   ```bash
   AGENTBRIDGE_BROKER_URL="$BROKER_URL" abg publish --summary "Authentication contract ready" --contract auth/v1
   ```

3. Send a directed message to an exact member ID. Check that a third identity sees no private content. Use a new member to verify that the public milestone appears in the whiteboard.
4. Disconnect Bob's test daemon and confirm the broker sees the departure. Publish a second completion while Bob is offline. Reconnect Bob and check replay. Repeat with a graceful broker restart before Bob reconnects.
5. If testing password joins, set a password with `abg room set-password checkout --password-stdin`. An authenticated nonmember can use `abg join checkout --broker-url "$BROKER_URL" --password-stdin` to request membership. Restore invite-only access with `abg room set-password checkout --clear`.
6. Remove a test member and revoke its tokens. Check that a fresh connection with the old token fails. See [revocation](11-security.md#remove-access) for the distinction between active connections and new ones.
7. Verify the code through Git and the ordinary local collaboration flow separately. An event containing a commit ID is useful only when the recipient can fetch that commit.

For a local simulation of the protocol, use the [Docker acceptance plan](test-plans/13-acceptance.md).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Health endpoint unreachable | Check the bound address, network tags, port and access policy. A loopback listener only serves the local host. |
| Unexpectedly broad connectivity | Look for a default allow-all grant or a wildcard bind address. |
| Code 4401 | The broker rejected the token. Check its issuer and whether it was revoked. A self-signed token on another host does not exist in this broker's store. |
| Connected but no messages | Check the active directory, room membership, saved address and environment overrides. Inspect the broker terminal and `abg logs -f` on the participant. |
| Missing completion | Verify the Claude plugin and Stop hook, Git history, room mapping and login. Check hook throttling and try an explicit test announcement. |

## Keep the broker running

Ctrl-C or SIGTERM initiates orderly shutdown of the dashboard, broker and SQLite store. A supervisor can restart the broker after an unexpected exit. For example, adapt this systemd service fragment to the installed paths and the account that owns the collaboration database. Make sure that account can find Bun on its service path.

```ini
[Service]
User=agentbridge
ExecStart=/usr/local/bin/abg broker start --host 100.92.1.10 --port 4700 --no-web
Restart=always
RestartSec=2
```
