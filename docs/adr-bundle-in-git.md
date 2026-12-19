# ADR: Plugin server bundles are committed to git

Status: Accepted · 2026-07-03

**Context.** `plugins/agentbridge/server/{bridge-server,daemon}.js` are artifacts that
`bun run build:plugin` produces from `src/`. Build artifacts usually don't belong in git, but
both install paths here **read these files straight out of the git repo**:

- the Claude Code plugin marketplace installs the plugin via `git` with no build step
  (`/plugin marketplace add raysonmeng/agent-bridge`);
- `.mcp.json` launches the server with `bun plugins/agentbridge/server/bridge-server.js` directly.

So these bundles **must** stay committed — otherwise a marketplace install ships an empty plugin.

**Decision.** Commit the bundles, and mark them `linguist-generated -diff` in `.gitattributes`
(GitHub collapses the diff, excludes them from language stats, and skips line-level merge). The
canonical build toolchain is the **pinned bun** (`packageManager` in `package.json`, currently
`bun@1.3.11`) — a different bun version changes the embedded `codeHash` and makes
`verify:plugin-sync` report a false out-of-sync.

**Consequences / conflict resolution.** When these files conflict in a PR, **do not hand-merge**
the minified output. Instead:

```bash
git checkout --theirs plugins/agentbridge/server/*.js   # or --ours; either side, just pick one
bun run build:plugin                                     # regenerate from src/ with the pinned bun
bun run verify:plugin-sync                               # confirm it matches src
git add plugins/agentbridge/server/*.js
```

`bun run check` runs `verify:plugin-sync`, so a missing or stale bundle fails the gate.
