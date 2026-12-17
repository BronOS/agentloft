---
worth: before isolated agents
where: daemon/src/auth/mod.rs (authenticate: the local socket), run/aloft.sock in the data folder
added: 2026-12-17
---
# the local socket is a way out of an agent's sandbox

An agent may run its commands in a sandbox of its own. If that sandbox can reach `run/aloft.sock`, a command there can
start a program outside it: by `overlay.open` with the agent's token, or, without the token, as the local shell, which
may open any terminal. ADR 0011's isolated mode must keep the socket and the data folder out of reach.

What 3.2 shows of it: an agent can start any program with `overlay.open`. That adds no reach: the child token is not a
boundary (same OS user, a process can drop its environment; ADR 0011 and foundations §2), and limiting `overlay.open`
alone would close nothing. Agents were given overlays on purpose.
