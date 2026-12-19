# 09. Cross-machine collaboration

June 25, 2026 · v3 design and implementation notes

A room coordinates people working on one objective across machines and repositories. Each participant uses a local client and a local checkout. The broker routes structured events. Git distributes the corresponding changes.

For example, one participant publishes a milestone when an authentication contract is ready. A teammate working on checkout can identify the repository and revision, fetch the code from the shared Git remote, and test the integration. A milestone is a progress report. It does not certify that tests passed.

## Identity and scope

| Concept | Purpose |
| --- | --- |
| Broker identity | Stable ID bound to a credential. Display names can repeat. |
| Client or agent | Local runtime with its own tools, permissions and capabilities |
| Session | A particular conversation or connection that can be replaced |
| Membership | Persisted authority to read and publish events for a room |
| Workspace mapping | The room selected for a local working directory |

The broker stamps the sender ID from the authenticated connection. The same broker identity on several devices still counts as one identity for addressing and sender suppression. Use distinct broker identities when participants need separate addresses. Local pair names and local client IDs do not create remote identities.

An ordinary directory and a Git worktree both work as workspaces. Mapping a directory selects its room. The broker separately checks membership. Native session resumption remains the responsibility of the client and adapter. The bridge can track session identifiers without transferring private conversation history.

## Messages and events

The [envelope](../src/backbone/envelope.ts) carries the room, sender, event kind, payload, timestamp, delivery mode and message identifiers. The message ID identifies the event, the trace ID relates forwarding steps and the idempotency key supports deduplication.

| Routing | Envelope | Audience |
| --- | --- | --- |
| Broadcast | Omit `to` | Other subscribed room members |
| Mention | Set `mentions` on a broadcast | Room members, with selected people highlighted |
| Direct | Set `to` to an array of exact IDs | Listed members, excluding the sender |

A mention is visible to the room. The broker restricts the wildcard mention to the room owner. Tool parameter names can differ from the wire fields. See the [Codex tool guide](CODEX-ROOMS.md) for private addressing.

A [completion](../src/task-completed.ts) can carry `summary`, `repo`, `branch`, `commit`, `contract` and `unblocks`. The Claude [Stop hook](../plugins/agentbridge/hooks/hooks.json) invokes the completion publisher. Hook publication is throttled by identity, repository, branch and commit. A manual announcement supplies its own summary.

Presence changes reflect subscriptions. A first connection for an identity can generate a join, and closing its last subscription generates a departure. Presence metadata can describe the host and available capabilities. Treat those declarations as information supplied by a participant.

## Delivery, storage and recovery

- `online_only` targets live subscribers. `store_if_offline` can queue messages for eligible members without live subscriptions. Replay requires an authorized subscription to the corresponding room.
- A successful publish does not guarantee receipt or execution. Client queues, disconnects and retries can still affect delivery. Ask for an explicit acknowledgement when the next step depends on receipt.
- [Room memory](../src/whiteboard.ts) has two representations. The event ledger records published envelopes. A bounded whiteboard distills public completions into recent milestones and available contracts. Directed completions stay off the public whiteboard. A new member can see the snapshot without replaying every conversation.
- The broker updates the ledger and whiteboard after live delivery. A storage failure can leave a delivered event absent from the snapshot.

The [broker](../src/broker.ts) uses three interfaces. An [identity provider](../src/backbone/identity.ts) authenticates clients, a [transport](../src/backbone/transport.ts) delivers live events, and a [store](../src/backbone/store.ts) holds durable state. The default deployment uses pre-shared tokens, in-process delivery and [SQLite](../src/backbone/store/sqlite-store.ts). One broker remains a single point of failure. On a restart, reconnecting clients can subscribe again and drain eligible pending events.

## Adapter responsibilities

A room adapter identifies the active workspace, publishes relevant events and presents incoming notifications through the client's own interface. Claude Code uses plugin hooks and a channel. Codex uses dynamic tools and queues notices for a suitable turn. A broker protocol simulation alone cannot demonstrate that a particular interactive client supports these operations.

## Future scheduling proposal

The original design also considered matching independent work to online machines with appropriate capabilities, spare quota and available time. A portable assignment would specify a room, repository, branch or base commit, task description and acceptance criteria. The receiving machine needs access to the repository. Work depending on uncommitted changes or local-only resources stays on the originating machine.

The proposed sequence was an offer, a claim and confirmation of one assignee. Completion would identify a revision on the shared remote. Automated quota-based assignment, transferring conversations between clients and editing another machine's files are outside the room protocol described here.

## Acceptance

The [Docker scenario](test-plans/13-acceptance.md) exercises the broker protocol with simulated clients. The [deployment guide](10-deployment.md#verify-three-machines) covers actual devices and interactive sessions. Review [security controls](11-security.md) before connecting real clients.
