---
worth: later
where: daemon/src/auth/peer.rs, daemon/src/lib.rs and every place the daemon starts a process
added: 2026-12-20
---
# Linux: the daemon as subreaper, so a double fork stays inside its terminal

The peer rule places a token-less `aloft` by its process: its terminal, its session, then its ancestors, and a
process with the daemon as an ancestor that no live run claims is nobody. A process that double-forks out of its
terminal (`fork`, `setsid`, `fork`, the middle one exits) is adopted by the system's first process. Its ancestry
then no longer reaches the daemon or a run, so it is outside: the local shell, the owner. The same holds for a
plugin's program that drops its token. `setsid nohup …` and a tmux server started inside a tab escape the same way.

The fix, Linux only: `prctl(PR_SET_CHILD_SUBREAPER, 1)` once at the daemon's start. Orphans of its descendants are
then adopted by the daemon itself, so the existing "an ancestor is the daemon" answers nobody. It does not cover
`systemd-run` or `at` (started by another service), and macOS has no equivalent.

The cost is reaping. Adopted orphans are the daemon's children: once they exit, each stays a zombie until the daemon
waits on it. A plain `waitpid(-1)` would also take the exit status of the daemon's own children, which their owners
(tokio, portable-pty, `std::process::Child`) wait on by pid; they would then fail with `ECHILD`. The reaper must peek
with `waitid(P_ALL, WEXITED | WNOHANG | WNOWAIT)` and reap only a pid the daemon did not start. That needs a registry of
the daemon's own children, written under a lock held across each spawn and its registration, at every spawn site:
`environment.rs`, `plugins/git.rs` (three), `plugins/deno/launch.rs`, `plugins/procs/env.rs` (two),
`plugins/procs/children.rs` and `terminal/pty.rs`. A new spawn site that forgets to register would lose its
child's exit status. Build and test it on a Linux machine: the check is a double fork from a tab whose `aloft` is then
nobody, and no zombie left once it exits.
