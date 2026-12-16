---
worth: later
where: client/src/terminal/TerminalView.tsx:58-62, 233-261
added: 2026-12-16
---
# keys for every tab wait behind one stalled paste

The page sends input one request at a time for all its tabs. A paste into a program that is not reading its input is
retried for up to 3 s (`PATIENCE_MS`), and keys typed in another tab meanwhile wait behind it. The program's full queue
is also recognised by the error's text ("not reading its input"), not by a code, so a reworded message would end the
retries. Fix: a queue per terminal, and an error code for a full input queue in the protocol. From the builder of
fix-8 and the review of round 2 (R2-N2, run 011).
