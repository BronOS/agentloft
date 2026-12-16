---
worth: later
added: 2026-12-15
---
# daemon nits from the Step 2 reviews

- D-17 says exit waits at most 2 s; it is now up to 2 s for close_all plus 1 s for close frames (lib.rs).
- After close, a connection reads and discards client messages for up to 5 s (CLOSE_LINGER).
- Limits before hello are 388 KiB, not 64 KiB: tokio-tungstenite 0.30 cannot change limits after the handshake.
- The stall timer is per frame, not per queue; no accept deadline; request ids and calls after close (reviewer round 0-2
  nits).
Value unresolved: each is bounded; fix when Step 3 touches the file.
