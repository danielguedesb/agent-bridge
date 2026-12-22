# Install and update test plan

This plan checks that [install.sh](../../install.sh) gives a working `abg` on any computer, that `abg update` installs the latest [release](../03-release.md#release-procedure) and that the [uninstall steps](../../README.md#uninstall) remove it.

## Automated

```bash
bun test src/integration-test/install.test.ts src/unit-test/update.test.ts src/unit-test/update-notifier.test.ts
bun test src/integration-test/release-script.test.ts src/unit-test/release-chain.test.ts
bun run build:cli && bun scripts/pack-release.mjs agentbridge.tgz && bun scripts/smoke-release.mjs agentbridge.tgz
```

The tests use empty home folders and a local stand-in for GitHub. They never touch the `abg` of whoever runs them.

| Behavior | Test |
| --- | --- |
| Install, update and removal work with one command each | `installs into an empty home, updates later and can be removed with Bun` |
| The command works in `sh`, Bash and Zsh | `runs in every shell that people may pipe it to` |
| Bun 1.4.0 to 1.4.2 report an update but keep the old package. The script notices | `updates with a Bun that keeps the package it has from the same address` |
| A checkout that used `bun link` hands over and keeps its files | `takes over from a checkout that` |
| Without Bun, a new terminal finds both commands afterwards | `installs Bun first where it is missing, in a way that a new terminal finds both` |
| The last lines say what is left to do | `says what to do when the shell finds no abg or another one` |
| A failure names its reason and keeps the version that works | `fails with a reason and keeps the version that works` |
| `abg update` runs the same script | `stays on the latest release, then installs a newer one` |
| No install, update or guide leads to the original project's npm package | `the fork stands on its own` |
| A release publishes exactly what was tested | `scripts/release.sh` |

## Manual

Run these after a change to `install.sh` and after each release. Bun's own installer and GitHub are real here.

1. On a computer without Bun, or in a container such as `debian:bookworm-slim` with `curl`, `unzip` and `ca-certificates`, run the install command from the README. Open a new terminal and run `abg --version`.
   - Expected: it prints the version of the latest release.
2. Run the install command again.
   - Expected: it ends with "Agents that are running keep the old version until you restart them."
3. With an older release installed, run `abg update` while a room is open.
   - Expected: the room keeps running, and `abg --version` prints the new version.
4. Follow the uninstall steps in the README.
   - Expected: a new terminal doesn't find `abg`. Bun and the listed folders are still there.
