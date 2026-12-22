# Recording the README demo

The [GIF](../../assets/readme-demo.gif) comes from one live session of Claude Code, Codex and Google Antigravity (`agy`) on December 22, 2026. The session took three and a half minutes, and the GIF shows 37 seconds of it. The project `shop` and its ticket were made up for the recording.

## What happened

1. `abg start` reopened a room with all three clients. Codex had listed a ticket tracker in an earlier session. The other two had none.
2. Claude Code got one request: *Fix SHOP-212. Split the work with the team and have it reviewed.*
3. Claude Code claimed the goal and asked Codex for the ticket. Codex asked for approval of some tool calls, read the ticket and sent the text.
4. Claude Code changed the prices and assigned the receipt to `agy`. Both wrote tests.
5. Codex reviewed the result with the `panel` skill and reported no findings. A separate test run after the session confirmed that all 12 tests pass.

A script typed the request, answered Codex's approval prompts and switched between the agents. The agents chose the division of work, the messages and the review themselves.

## Reproduce the session

[Install AgentBridge](../../README.md#quick-install) and sign in to all three clients. This uses quota of each. Create a Git project `shop` with a `package.json` and these two files.

```ts
// src/pricing.ts
/** What an order costs, in cents. */
export function total(units: number, unitPrice: number) {
  const discount = units > 100 ? 0.1 : 0;
  return Math.round(units * unitPrice * (1 - discount));
}
```

```ts
// src/receipt.ts
import { total } from "./pricing";

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** One line of a receipt, such as "10 x $2.50 = $25.00". */
export function receiptLine(units: number, unitPrice: number) {
  return `${units} x ${money(unitPrice)} = ${money(total(units, unitPrice))}`;
}
```

Connect Codex, and only Codex, to a ticket tracker that has the ticket below. For the recording, that was a small MCP server that knows nothing else.

> **SHOP-212: Orders of exactly 100 units get no discount.** The 10% volume discount starts at 100 units, not at 101. The receipt must also show what the customer saved, for example: 100 x $2.50 = $225.00 (you save $25.00). Orders without a discount keep the old line.

Run `abg start`. Open Codex first and ask it to tell its teammates what it has. After that, give Claude Code the request from above. Results and wording vary from run to run.

## How the GIF was made

The terminal had 112 × 34 characters. Everything that `abg start` drew was saved with its time, and the pictures were rendered from that. The shell prompt at the start, the captions and the length of each scene were added afterwards.

Before rendering, we replaced the folder's path with `~/code/shop` and removed account names, plans and usage limits. We also hid two things in Claude Code's pane: an older chat above the request, and a tip about its auto mode at the end. Claude Code and Codex ran without most of the recorder's own plugins and connectors.
