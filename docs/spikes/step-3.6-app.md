# Step 3.6, the Mac app: the report

The desktop app is packed as a `.dmg` with its own daemon inside, for Homebrew (ADR 0052). 2026-12-24.

## What was checked

- **On GitHub's Mac** (Darwin 25.6, Apple silicon, Gatekeeper on), run 51647188210: the app copied from the `.dmg` to
  `/Applications` has a whole signature and opens a window on its own daemon. Marked as downloaded, as Homebrew leaves
  it, its `aloft` installed the login service, and the daemon copied out of the app ran. A newer version then replaced
  that one, and the old one was gone.
- **On Linux**: the same configuration, unpacked, opens its window. `desktop/e2e/update.spec.ts`: the app asks before it
  replaces an older daemon; Later leaves it, Restart replaces it.
- The suites on Linux: `cargo test` 1801, 3 ignored; clippy and fmt clean; desktop unit 118, e2e 61, 1 skipped; client
  unit 766, e2e in Chromium 348, 9 skipped, and in WebKit 210, 10 skipped; SDK 244.

## Not checked

- A person's Mac: the first start through Gatekeeper's question, the first-run page, the update question on a Mac.
- `brew install`: it needs a published release.
- The Mac app installing on a server over SSH.

## Found on Oleg's Mac with v0.1.0 (2026-12-24), fixed in 0.1.1

- The agents did not start: an installed daemon and its own plugins are inside the data folder, and the rule against
  linking a folder there refused them too. On a server it was the same.
- An update would have lost them as well: the plugin's row kept the path in the version's folder that the update removes.

No test had seen it, because the tests' bundled plugins were outside the data folder. `daemon/tests/bundled_agents.rs`
now has them where an installed daemon does, and its restart is an update.
