---
worth: yes
added: 2026-12-17
---
# Install the daemon on a server over SSH, from the app's first run

Oleg's idea while shaping Step 3.2 (run 012): the desktop app as a small client for a remote daemon, with nothing
installed locally. Its first run offers "Use this computer" and "Connect to another computer"; the second can also
**install agentloft on that server over SSH** (copy the daemon, write the systemd user unit or launchd agent, start
it), then pair this app with it as a device.

Belongs to Step 3.6 (remote: the SSH and direct picker, packaging). Step 3.2 only keeps the way open: the app never
assumes a local daemon, offers the local service install instead of doing it silently, and reads the local data folder
only when it connects to the local daemon.

Connecting over SSH is built (2026-12-24, ADR 0049); this item is now the install and the update. It needs release
builds for the servers' systems. The app already tells the cases apart: no agentloft there, not running, or too old
(`saidWrong` in `desktop/src/main/ssh.ts`).
