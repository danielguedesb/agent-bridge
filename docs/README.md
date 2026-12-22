# AgentBridge documentation

Start with the [quick start](../README.md#quick-start), then choose the guide for your setup.

| Setup | Guide |
| --- | --- |
| Multiple native clients in one project | [Local rooms](LOCAL-ROOMS.md) covers the dashboard, shared checkouts, optional worktrees, assignments and team commands |
| One Claude Code channel and one Codex thread | [Classic pair](CLASSIC-PAIR.md) covers installation, command flags, message delivery, configuration and quota recovery |
| Collaboration across machines | Follow the [user manual](manual/manual-en.md#set-up-a-shared-room) and review [room security](11-security.md) |
| Codex on a remote broker | [Codex remote rooms](CODEX-ROOMS.md) covers dynamic tools, upgrades and delivery limits |

## Development history

These notes summarize the original design discussions and incident reports. The dates describe the work at that time. Some proposals remain open, including [requests for additional adapters](https://github.com/raysonmeng/agent-bridge/issues/212).

| Stage | Date in 2026 | Focus |
| --- | --- | --- |
| [01. First collaboration](01-local-bridge.md) | March 21–25 | Filtering, turn coordination and roles |
| [02. Packaging](02-runtime.md) | March 25–27 | CLI, foreground bridge and background daemon |
| [03. Publishing and the Codex protocol](03-release.md) | March 29–31 | Approval requests and the release process |
| [04. Connection failures](04-recovery.md) | April 14–24 | Resume, stale sessions and initialization |
| [05. Independent pairs](05-pairs.md) | May 20–June 10 | Port allocation, liveness probes and recovery |
| [06. Turn protocol](06-turns.md) | June 11 | Turn state, steering and interruption |
| [07. Quota coordination](07-budget.md) | June 10–18 | Admission, checkpointing and resume |
| [08. Multi-agent design](08-multi-agent-design.md) | March proposal | Identities, sessions, routing and adapters |
| [09. Cross-machine collaboration](09-rooms.md) | June 25 | Broker, membership, delivery and shared state |
| [10. Deployment](10-deployment.md) | June 26 | Private networks, credentials and operations |
| [11. Room security](11-security.md) | June 26 | Trust boundaries and controls |

## Maintenance and validation

- [Troubleshooting](TROUBLESHOOTING.md)
- [Why plugin bundles are committed](adr-bundle-in-git.md)
- [Docker acceptance plan](test-plans/13-acceptance.md) and [recorded results](test-plans/13-acceptance-results.md)
- [Room delivery test plan](test-plans/14-room-delivery.md)
- [Room terminal input test plan](test-plans/15-room-terminal-input.md)
- [Room identity test plan](test-plans/16-room-identity.md)
- [Shared access and agent control test plan](test-plans/17-shared-access.md)
- [Room skills test plan](test-plans/18-room-skills.md)
- [Install and update test plan](test-plans/19-install-and-update.md)
- [Three-machine verification](10-deployment.md#verify-three-machines)
- [Recording the demo](demo/RECORDING.md)
