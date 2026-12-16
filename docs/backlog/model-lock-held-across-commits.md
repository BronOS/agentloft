---
worth: later
where: daemon/src/domain/terminals.rs:34-56 (and the other domain writes)
added: 2026-12-16
---
# the model's write lock is held across SQLite commits

A domain write takes the model's write lock, then commits to the store under it (`terminals.rs`: `self.write()`, then
`self.store.transact(...)`). Whatever reads the model meanwhile (`grant()` on every request, the outbox's filter for
events) waits for the commit, and a commit can wait on a WAL checkpoint's fsync. The waits are short on a healthy disk
but grow with a slow or busy one. Fix: commit first, then apply the change to the model under the lock, with the
ordering the outbox needs. From the round-0 code review (N6, run 011).
