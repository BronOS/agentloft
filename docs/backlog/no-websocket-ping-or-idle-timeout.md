---
worth: yes
added: 2026-12-15
---
# no WebSocket ping or idle timeout: a vanished client keeps the terminal's size

A client that disappears without closing (sleep, network drop) stays a viewer and, if it owned the size, keeps it until
the OS notices the dead TCP connection. Add a ping with a deadline, and drop the viewer on a missed pong. Step 2 report,
bet 3.
