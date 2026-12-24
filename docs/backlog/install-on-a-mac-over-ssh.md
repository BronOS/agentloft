---
worth: maybe
added: 2026-12-24
---
# Installing agentloft on another Mac over SSH

The app installs on Linux servers only (ADR 0051); for a Mac it says to do it there. To find out first, on a real one:
whether a launchd agent can be started over SSH with nobody logged in at its screen (`launchctl bootstrap gui/<uid>`
needs that session), and what runs instead. Then `remoteCommand` needs macOS's data folder and `shasum`, and
`aloft service install --restart` a launchd half.
