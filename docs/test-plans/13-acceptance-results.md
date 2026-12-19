# Docker acceptance run

This is a translated record of the June 2026 run. The message summaries below are translated into English.

- Run at 2026-06-26 14:11:42 +0800
- Branch feat/v3-tailscale-docs · HEAD 80643a1
- One broker, six simulated clients and a provisioner

## Overall result  PASS ✅

## Exit codes (zero means all assertions passed)

| Agent | Exit code |
|---|---|
| alice | 0 |
| bob | 0 |
| bob2 | 0 |
| carol | 0 |
| dave | 0 |
| intruder | 0 |

## Assertions (sorted, duplicates removed)
```
| 2026-06-26T06:11:27.254987975Z [provision] ASSERT s13-5-session-continuity PASS: first=new, second=resumed, prev=sess-1
| 2026-06-26T06:11:28.005137886Z [intruder:claude] ASSERT s13-7-psk PASS: bogus token rejected (Error: broker auth failed)
| 2026-06-26T06:11:29.002331351Z [bob:codex] ASSERT s13-1-completion PASS: got alice's completion (contract=auth/v1, summary=Auth contract ready)
| 2026-06-26T06:11:29.025321008Z [bob2:codex] ASSERT s13-6-broadcast-all PASS: bob2 received the broadcast completion (broadcasts reach all members)
| 2026-06-26T06:11:30.431537413Z [alice:claude] ASSERT s13-1-from-skip PASS: alice never receives her own events (loop prevention)
| 2026-06-26T06:11:30.431581538Z [alice:claude] ASSERT s13-2-dm-roundtrip PASS: received bob's ack DM
| 2026-06-26T06:11:30.434684912Z [bob:codex] ASSERT s13-2-dm-recv PASS: received alice's DM addressed to bob@
| 2026-06-26T06:11:31.586796182Z [alice:claude] ASSERT s13-4-offline-trigger PASS: dave was offline when the 2nd event was published
| 2026-06-26T06:11:38.032402267Z [bob2:codex] ASSERT s13-6-dm-disambiguation PASS: bob2 correctly did NOT receive bob@'s DM — routed by id, not displayName
| 2026-06-26T06:11:38.600644135Z [dave:claude] ASSERT s13-4-offline-replay PASS: reconnect drained the offline event (summary=Second wave for offline replay)
| 2026-06-26T06:11:38.996625747Z [carol:gemini] ASSERT s13-3-whiteboard-on-join PASS: late-joiner got the whiteboard snapshot (contractsReady=auth/v1)
```

## Identity provisioning, room membership and session continuity
```
| 2026-06-26T06:11:27.224149906Z [provision] alice@team.dev ("Alice") token→token-alice, joined team-room
| 2026-06-26T06:11:27.233458151Z [provision] bob@team.dev ("Bob") token→token-bob, joined team-room
| 2026-06-26T06:11:27.238546691Z [provision] bob2@team.dev ("Bob") token→token-bob2, joined team-room
| 2026-06-26T06:11:27.245990021Z [provision] carol@team.dev ("Carol") token→token-carol, joined team-room
| 2026-06-26T06:11:27.250656144Z [provision] dave@team.dev ("Dave") token→token-dave, joined team-room
| 2026-06-26T06:11:27.254987975Z [provision] ASSERT s13-5-session-continuity PASS: first=new, second=resumed, prev=sess-1
| 2026-06-26T06:11:27.262744347Z [provision] done (room=team-room, 5 identities)
```

## Events received by each client
```
| 2026-06-26T06:11:28.097371219Z [dave:claude] RECV event kind=member_joined from=bob@team.dev to=- summary=-
| 2026-06-26T06:11:36.082097399Z [carol:gemini] RECV event kind=task_completed from=alice@team.dev to=- summary=Auth contract ready
| 2026-06-26T06:11:36.082117316Z [carol:gemini] RECV event kind=task_completed from=alice@team.dev to=- summary=Second wave for offline replay
| 2026-06-26T06:11:36.082683065Z [carol:gemini] RECV whiteboard room=team-room contractsReady=["auth/v1","checkout/v1"]
| 2026-06-26T06:11:38.495230057Z [carol:gemini] RECV event kind=member_joined from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:38.537078372Z [carol:gemini] RECV event kind=member_left from=bob2@team.dev to=- summary=-
| 2026-06-26T06:11:38.601124968Z [carol:gemini] RECV event kind=member_left from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:28.943862003Z [dave:claude] RECV event kind=task_completed from=alice@team.dev to=- summary=Auth contract ready
| 2026-06-26T06:11:38.495557641Z [dave:claude] RECV event kind=task_completed from=alice@team.dev to=- summary=Second wave for offline replay
| 2026-06-26T06:11:38.495665724Z [dave:claude] RECV whiteboard room=team-room contractsReady=["auth/v1","checkout/v1"]
| 2026-06-26T06:11:38.536749455Z [dave:claude] RECV event kind=member_left from=bob2@team.dev to=- summary=-
| 2026-06-26T06:11:28.944173044Z [bob:codex] RECV event kind=task_completed from=alice@team.dev to=- summary=Auth contract ready
| 2026-06-26T06:11:30.432039371Z [bob:codex] RECV event kind=dm from=alice@team.dev to=["bob@team.dev"] summary=Please continue checkout using auth/v1
| 2026-06-26T06:11:31.484938895Z [bob:codex] RECV event kind=member_left from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:31.593647013Z [bob:codex] RECV event kind=task_completed from=alice@team.dev to=- summary=Second wave for offline replay
| 2026-06-26T06:11:28.028633250Z [bob2:codex] RECV event kind=member_joined from=alice@team.dev to=- summary=-
| 2026-06-26T06:11:28.078342978Z [bob2:codex] RECV event kind=member_joined from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:28.097015594Z [bob2:codex] RECV event kind=member_joined from=bob@team.dev to=- summary=-
| 2026-06-26T06:11:28.944009461Z [bob2:codex] RECV event kind=task_completed from=alice@team.dev to=- summary=Auth contract ready
| 2026-06-26T06:11:31.485097853Z [bob2:codex] RECV event kind=member_left from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:31.594074929Z [bob2:codex] RECV event kind=task_completed from=alice@team.dev to=- summary=Second wave for offline replay
| 2026-06-26T06:11:32.954315897Z [bob2:codex] RECV event kind=member_left from=bob@team.dev to=- summary=-
| 2026-06-26T06:11:35.093179096Z [bob2:codex] RECV event kind=member_left from=alice@team.dev to=- summary=-
| 2026-06-26T06:11:36.082301774Z [bob2:codex] RECV event kind=member_joined from=carol@team.dev to=- summary=-
| 2026-06-26T06:11:38.495219766Z [bob2:codex] RECV event kind=member_joined from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:28.077372103Z [alice:claude] RECV event kind=member_joined from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:28.097209969Z [alice:claude] RECV event kind=member_joined from=bob@team.dev to=- summary=-
| 2026-06-26T06:11:29.002980726Z [alice:claude] RECV event kind=dm from=bob@team.dev to=["alice@team.dev"] summary=Acknowledged, starting with auth/v1
| 2026-06-26T06:11:31.484842312Z [alice:claude] RECV event kind=member_left from=dave@team.dev to=- summary=-
| 2026-06-26T06:11:32.954356230Z [alice:claude] RECV event kind=member_left from=bob@team.dev to=- summary=-
```

## Broker log excerpt
```
| 2026-06-26T06:11:27.782237070Z [broker] broker listening on 0.0.0.0:4700
| 2026-06-26T06:11:27.782348987Z [broker] up on 0.0.0.0:4700 (db /data/collab.db)
| 2026-06-26T06:11:27.910785387Z [broker] conn #1 authenticated as bob2@team.dev
| 2026-06-26T06:11:28.004739011Z [broker] conn #2 closed
| 2026-06-26T06:11:28.026754543Z [broker] conn #3 authenticated as alice@team.dev
| 2026-06-26T06:11:28.076697562Z [broker] conn #4 authenticated as dave@team.dev
| 2026-06-26T06:11:28.096285470Z [broker] conn #5 authenticated as bob@team.dev
| 2026-06-26T06:11:31.484913603Z [broker] conn #4 closed
| 2026-06-26T06:11:32.954178189Z [broker] conn #5 closed
| 2026-06-26T06:11:35.093377888Z [broker] conn #3 closed
| 2026-06-26T06:11:36.076202068Z [broker] conn #6 authenticated as carol@team.dev
| 2026-06-26T06:11:38.486933520Z [broker] conn #7 authenticated as dave@team.dev
| 2026-06-26T06:11:38.536844164Z [broker] conn #1 closed
| 2026-06-26T06:11:38.600673093Z [broker] conn #7 closed
| 2026-06-26T06:11:42.504540994Z [broker] conn #6 closed
```

## Coverage

- This simulation checks completion broadcasts, direct messages, late joins, offline replay, identity disambiguation, token rejection and event payloads.
- Live interactive CLIs, local pair behavior and Tailscale ACLs require separate checks. See [deployment guidance](../10-deployment.md).
