---
worth: later
where: daemon/src/restore.rs:31, daemon/src/lib.rs:213
added: 2026-12-16
---
# a project folder on a hung mount keeps the daemon from starting

`State::restore` runs before the daemon listens, and checks each project's folder with `is_dir()` on the runtime's
thread, in the loop. A stat that hangs (an NFS or SMB mount that is gone) would hold the start, so the browser shows
nothing and `aloft` cannot connect. A missing folder is fine (the tab comes back marked, the daemon starts at once;
`client/e2e/goals/6-open-questions.spec.ts`). The hung case is from reading the code: QA could not make a hung mount
without root. Fix: stat on a blocking thread with a timeout, and treat a timeout as a missing folder, or restore after
listening. Left over from Step 3.1 (QA, run 011).
