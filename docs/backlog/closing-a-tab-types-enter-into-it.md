---
worth: soon
where: daemon/src/terminal/pty.rs (the writer from portable-pty)
added: 2026-12-22
---
# Closing a tab types Enter into it

portable-pty 0.9.0 writes a newline and the end-of-file character to the pty when its writer is dropped
(`UnixMasterWriter`'s `Drop`, `src/unix.rs`). A program still reading at that moment gets an Enter nobody pressed. A
command left half typed at a shell's prompt could run as its tab closes; an agent could be sent a draft.

Seen on 2026-12-22 on Linux: with seven e2e runs side by side, `8-two-windows.spec.ts` ("typing survives what another
window does") found a newline in the closed terminal's file, though it never presses Enter. The hangup usually ends
the program first, so it is rare. A shell running its half-typed line this way has not been tried.

Find out first: a shell with a draft such as `touch /tmp/x` and a hangup that comes late. A fix writes through a file
descriptor of the daemon's own (a duplicate of the master's) so nothing is written at the drop, or drops the writer
only once the session is gone.
