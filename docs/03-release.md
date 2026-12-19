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

1. [release-on-merge.yml](../.github/workflows/release-on-merge.yml) checks a push to `master`, runs `bun run check`, synchronizes the patch version across the package, marketplace and plugin manifests, rebuilds the bundles and pushes a release commit.
2. [auto-release.yml](../.github/workflows/auto-release.yml) handles a version change by creating the corresponding tag and GitHub release. If a tag already exists at a different revision, investigate the mismatch before publishing.
3. [publish.yml](../.github/workflows/publish.yml) checks the released revision, builds the distributable package, starts the built CLI and checks the contents of the npm tarball. After publishing, it checks the registry and installs the published CLI to verify the version and startup. A failure at this last stage leaves the release live.

### Required setup

- Set the repository secret `RELEASE_PAT` to a fine-grained personal access token with `contents: write`. Both the version push and the release creation need the token so the next workflow runs. The default `GITHUB_TOKEN` would leave the release chain incomplete.
- If branch protection applies, permit the release identity to push the version commit to `master`.
- Set the `NPM_TOKEN` repository secret for the publishing step.

### Version control

Use `[skip release]` in the head commit message to skip an automatic bump. The workflow skips its own `chore(release):` commits, bot pushes and pushes that already changed the version. To prepare a coordinated minor or major release, run `bun run release:bump minor` or `bun run release:bump major`, check the generated artifacts, then submit the synchronized changes through the normal review process.

Concurrent merges may ship together under one version. A failed push retries against the latest branch tip, up to three attempts, checking the tip again before bumping it. If the version already advanced, the workflow leaves it alone.

### Test a global install

The installer replaces the global package and stops managed sessions after successful installation. Save work first. Preview with `node scripts/install-global.mjs local --dry-run`.

```bash
bun run install:global:local   # build, verify, pack and install this checkout
bun run install:global:npm     # restore npm's latest package
```

`install:global` is an alias for the local installer. When sessions are active, it asks on a terminal and refuses unattended installation unless forced. The npm postinstall hook also stops sessions on an explicit global install. `AGENTBRIDGE_POSTINSTALL_STOP=0` disables the hook's stop step and `=1` forces it. Ordinary local dependency installs leave sessions running.

The CLI and the Claude plugin have separate installation paths. To test a local plugin, run `bun src/cli.ts dev` from the checkout, then restart Claude Code or run `/reload-plugins`. Build the [committed bundles](adr-bundle-in-git.md) with the pinned Bun version.

For custom ports or a pinned state directory, see [manual pair configuration](05-pairs.md#manual-configuration).
