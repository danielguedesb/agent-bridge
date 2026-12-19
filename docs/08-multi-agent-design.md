# 08. Multi-agent design proposal

March 2026 · historical design for v2

The proposal explored how to support several full, interactive clients at once. For the commands available in this checkout, see the [README](../README.md). The [room design](09-rooms.md) describes the separate cross-machine broker.

## What makes a participant distinct?

A single pointer to an attached Claude session could represent only one frontend. Replacing the pointer on every connection disconnected a healthy peer. Indexing by product name would still collapse two Claude Code clients into one.

The proposed registry tracks three separate facts.

| Fact | Example | Lifetime |
| --- | --- | --- |
| Client type | Claude Code | Describes the adapter and available operations |
| Logical participant ID | `reviewer` | Owns membership and addressed messages |
| Connection or session ID | `session-42` | Identifies the current attachment and its pending calls |

Two logical participants can share a client type. A reconnect can change the session while preserving the participant ID. A late close or response from the old session must leave the new attachment intact.

## Responsibilities

- **Adapter.** Launch or attach to a native client. Translate its events, tools and turn lifecycle into the bridge protocol. Keep permission prompts and private session state in that client. Serialize requests when the client accepts only one active turn.
- **Registry.** Track identities, connections, liveness and advertised capabilities. Discover participants without making them implicit recipients.
- **Room.** Define the audience for a collaboration. Explicit membership determines who can send and receive. Disconnecting one member leaves the collaboration available to others.
- **Router.** Deliver to the named recipients or the eligible room members. Suppress delivery to the origin and prevent loops. Reject unknown or ambiguous targets.
- **Policy.** Suggest roles, pairings or a division of labor according to user preferences. Keep these decisions separate from transport.

The proposal allowed a participant to belong to several rooms with one default context. An unassigned participant could be discovered without receiving messages from other unassigned clients. The suggested room controls included explicit invitations, acceptance, departure and selection of a default room.

## Connection and delivery

1. Authenticate, negotiate a compatible protocol and exchange capabilities.
2. Register a new participant or present valid credentials for an existing identity. Reject an invalid resume explicitly. Resolve a contested live attachment before allowing a replacement.
3. Choose a room by explicit address or established context. Validate membership before delivery. A direct message stays within its recipient list.
4. Distinguish acceptance by the router, transmission to the client and acknowledgement by the recipient. Report failures with a stable request ID and whether retrying is safe.
5. On disconnect, release only the affected session. A liveness probe can distinguish a quiet session from an abandoned connection.

A slow recipient needs a bounded queue and an explicit overflow policy. A recipient that supports polling can retrieve messages from an inbox. A client with a native push channel can accept notifications directly. Each adapter must account for its own backpressure and turn boundaries.

## State and recovery

The original persistence proposal used SQLite for identities, membership, default room bindings, resume metadata and pending deliveries. Heartbeat timers and open sockets are transient. Rebuild identities and membership before replaying unexpired messages, then recheck authorization before handing each message to a new session.

Discovery files and local credentials belong in the user's state directory with restricted permissions. Logs should distinguish registration, failed authentication, rejected routing and session replacement without exposing credentials.

## Validation cases

- Start two clients of the same type with distinct IDs. An addressed message reaches only its intended recipient. A broadcast reaches all eligible peers except its sender.
- Register a third client while the first two are active. Existing connections survive. A second collaboration in another pair stays isolated.
- Disconnect one participant during delivery and reconnect it. A stale connection cannot acknowledge or drain work belonging to the replacement.
- Keep one runtime busy and a second one idle. Other eligible members can continue working.
- Retain the original two-terminal workflow for users who supply no additional configuration.
