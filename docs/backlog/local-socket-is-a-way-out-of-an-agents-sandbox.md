---
worth: before an isolated agent can start (write guests, or an adapter whose trusted() can answer true)
where: daemon/src/agents/start.rs (admit, launch), daemon/src/plugins/fence_macos.rs and fence_linux.rs, daemon/src/auth/mod.rs (authenticate: the socket and the local token), run/aloft.sock
added: 2026-12-17
---
# the local socket is a way out of an agent's sandbox

An agent may run its commands in a sandbox of its own. If that sandbox can reach `run/aloft.sock`, a command there can
start a program outside it: by `overlay.open` with the agent's token, or, without the token, as the local shell, which
may open any terminal. ADR 0011's isolated mode must keep the socket and the data folder out of reach.

What 3.2 shows of it: an agent can start any program with `overlay.open`. That adds no reach: the child token is not a
boundary (same OS user, a process can drop its environment; ADR 0011 and foundations §2), and limiting `overlay.open`
alone would close nothing. Agents were given overlays on purpose.

## After Step 3.4 (security review, 2026-12-22)

Still open, but nothing shipped can reach it: every isolated start or Run again goes through `admit()`, and the bundled
adapters' `trusted()` always answers false, so no isolated agent runs; their isolated modes also give the model no free
shell (Claude: `--tools Read,Grep,Glob`; Codex: `--sandbox read-only`, whose Seatbelt denies the socket connect on
macOS; unverified on Linux).

Why it is not closed: nothing keeps the socket or the data folder out of an isolated agent's reach. The peer rule
(ADR 0034) places a token-less `aloft` as the isolated agent only while it stays in the run's session; after a double
fork, `setsid nohup` or a tmux server it is the local shell, the owner. And `<data>/local-token` signs in as the owner on
the socket and over TCP loopback too, so blocking the socket alone would not close it. The isolation today is the CLI's
own and the adapter's promise; core does not enforce it.

What it needs:
1. Core keeps an isolated run away from the daemon: start its pty program under core's own fence (as for Deno),
   denying reads of `<data>` (the local token and the store), connects to `run/aloft.sock` and TCP connects to the
   daemon's port. A fence is inherited across fork, so the double fork stops mattering.
2. The fenced agent's `aloft hook` and plugin commands then need a channel the fence allows, such as a per-terminal
   socket outside `<data>/run` that only ever signs in as that terminal's agent (identity by which socket, not by pid);
   without one its status breaks.
3. A test with an isolated stand-in run: a double-forked token-less `aloft` and a read of the local token both fail, and
   its hooks still arrive.

`linux-subreaper-for-the-peer-rule` closes only the double fork, on Linux only, and not the local token; item 1 closes
both on both systems.

