---
worth: later
where: daemon/src/network/listener.rs (`settle`), desktop/src/main/main.ts
added: 2026-12-24
---
# The localhost port is free for a moment while the listen address changes

Going from `127.0.0.1` to `0.0.0.0` closes the loopback socket before the wide one opens (Linux refuses both at once).
Another user's program on this computer could take the port in between. The daemon then says it could not listen and
tries again every 5 seconds, but the desktop app still takes `localhost:<port>` for the daemon's and would load that
page with its full bridge. The same holds when the port moves.

Shape: the daemon tells the app over the socket whether it holds `localhost` itself, and the app loads nothing while it
does not. Found by Codex's review of Step 3.6 (plausible, not reproduced).
