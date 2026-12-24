# ADR 0052: the Mac app is a .dmg, installed with Homebrew

Date: 2026-12-24. Status: accepted (Oleg asked for it; not tried on a person's Mac yet).

## Context
The app ran only from a checkout. People should install it with `brew install --cask bronos/tap/agentloft`, as they do
cc-cockpit.

## Decision
- **electron-builder packs it** (`desktop/electron-builder.yml`, `scripts/build-app`): a `.dmg` for Apple silicon.
- **The release is inside, unpacked and as it was built**, in `Contents/Resources/agentloft/`. The app starts its daemon
  and `aloft` from there. It is not signed again: the daemon runs its Deno only with the pinned sha256.
- **The app has the sums of the Linux packages** and downloads one when a server needs it (ADR 0051). A build that is no
  release has nowhere to download from, so it carries the packages.
- **Signed ad hoc, not notarised**: macOS asks once at the first start. Notarising needs a paid Apple account.
- **The cask lives in Oleg's own tap** (`scripts/render-cask`), and puts `aloft` on the PATH.
- **After an update the app asks before it replaces the daemon that runs.** The daemon says its release in `welcome`, on
  the local socket only. The app offers its own when that is another build and not an older version. A login service is
  replaced by `aloft service install --restart`, now on a Mac too.
- **The packed app takes no Node options and runs only its own archive** (Electron's fuses).

## Alternatives
- **Homebrew's own cask list**: it takes no apps that Gatekeeper refuses.
- **The app updates itself**: needs Apple's signature on a Mac. Later.

## Consequences
`brew uninstall` leaves the daemon and its data: `aloft service uninstall` comes first, and `--zap` removes the data.
Linux can be packed from the same configuration; no installer for it is made yet.
