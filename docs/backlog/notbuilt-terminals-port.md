---
worth: later
where: daemon/src/lib.rs:201
added: 2026-12-16
---
# the daemon wires a terminals port that is a fake

`lib.rs:201` passes `ports::fake::NotBuilt` as `terminals_port`. Nothing calls it today, so it does no harm, but code
that starts using the port would reach a stub in the real daemon and fail only at run time. Wire the real port or
remove the field until a step needs it. From the round-0 code review (N4, run 011).
