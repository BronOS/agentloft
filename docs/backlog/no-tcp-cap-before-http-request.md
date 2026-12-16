---
worth: later
where: daemon/src/lib.rs
added: 2026-12-16
---
# no limit on TCP connections before the HTTP request

`axum::serve` has no header-read timeout and no cap on open connections; the 64-connection cap applies only from the
WebSocket upgrade. A local process could hold many idle sockets open against the loopback listener. Raised by the
security planner in Step 3.1. Loopback only in 3.1, so the exposure is a process already running as the user; the
value turns on Step 3.6 (binding beyond loopback), which should settle it with a header timeout and a connection cap.
