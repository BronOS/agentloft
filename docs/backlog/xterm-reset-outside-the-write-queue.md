---
worth: later
where: client/src/terminal/xterm.ts:84
added: 2026-12-16
---
# the client's clear resets xterm.js outside its write queue

`clear: () => term.reset()` acts at once, while output written just before may still be waiting in xterm.js's write
queue: that output is then parsed after the reset and drawn on the cleared screen. `sdk/src/xterm/apply.ts` exists to
avoid exactly this for snapshots and resizes (queued behind an empty write's callback). Route the reset the same way.
From the round-0 code review (N14, run 011).
