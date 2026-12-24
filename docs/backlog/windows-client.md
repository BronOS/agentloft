---
worth: later
added: 2026-12-24
---
# The desktop app on Windows, as a client

Oleg, 2026-12-24: "will back to windows later". The client only: about 60 of the daemon's files use Unix features, and WSL
is the likely way to run a daemon there (not tried).

What it needs:
- The tunnel (ADR 0049): `ssh` listens on a Unix socket for the app. Microsoft's `ssh` probably cannot (not checked), so a
  second loopback port in its place.
- The askpass program: `aloft` and its socket to the app are Unix only.
- The app without a local daemon, key files' paths, ending `ssh` and its children, an installer, a machine to test on.
