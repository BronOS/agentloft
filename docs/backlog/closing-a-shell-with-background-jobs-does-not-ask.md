---
worth: later
where: daemon/src/terminal/pty.rs:foreground
added: 2026-12-25
---
# closing a shell does not ask about its background jobs

A shell asks before its tab closes while a program runs in front in it. A job in the background (`cmd &`, or stopped
with Ctrl+Z) does not count, and closing ends it too. Counting every process of the session would ask for shells that
are idle: some prompts keep a helper process running. To settle: whether the owner uses background jobs in tabs, and
how a job is told from such a helper.
