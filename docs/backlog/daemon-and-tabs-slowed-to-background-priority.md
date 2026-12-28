---
worth: later
where: aloft/src/service.rs:180
added: 2026-12-28
---
# the daemon and every tab can be held at macOS's background priority

On 2026-12-28, with Civilization V full screen and for a while after it was closed, the installed daemon (0.4.0) and
all its tabs ran at priority 4: a 3 ms sleep took 94 ms and CPU work ran about 6.5 times slower, so agents, builds and
tests in tabs did too. By 16:35 it was back at 37 by itself. The service already has `ProcessType` `Interactive`.

Likely cause, not proven: macOS's Game Mode, which holds background work back for a full-screen game. What would settle
it: watch the daemon's priority (`ps -o pri`) while a game starts, runs with Game Mode off, and ends. If it is Game Mode,
the most agentloft can do may be to say so; if it stays slow after the game, look for what brings it back.
