---
worth: later
where: daemon/src/state.rs:590
added: 2026-12-16
---
# a second close of a tab blocks a handler while the first one's store write is slow

When a tab is closed twice (two clients, or a person's close racing a close-on-exit), the second waits for the first
one's store write on a `std::sync::Condvar` (`wait_timeout_while`, up to `CLOSING_WAIT`, 10 s), inside a synchronous
handler. That holds a runtime thread for as long as the store stalls. Only a store that stalls makes it show. Fix: an
async wait (a `watch` or `Notify`). From the review of round 2 (R2-N1, run 011).
