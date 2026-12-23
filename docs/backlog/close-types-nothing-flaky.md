---
worth: yes
where: daemon/src/terminal/pty/tests.rs (a_close_types_nothing)
added: 2026-12-23
---
# `a_close_types_nothing` failed once in a full run

On Linux, in one full `cargo test -p agentloft-daemon --lib`: `read_until` (line 29) did not get the output it waited for
within its deadline. The same code then passed 15 runs of the test alone and two full runs. Not known whether "up" or the
echo of "draft" was missing.

Find which one before raising the deadline: a write to the pty whose echo never comes would be a product bug.
