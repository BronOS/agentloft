---
worth: yes
where: daemon/src/plugins/procs.rs
added: 2026-12-18
---
# on macOS a plugin's program can leave a process the reaper never sees

macOS has no subreaper, so the shim that runs a plugin's program finds what to kill by walking the processes below
it, and remembers each one it sees (each loop, at most a second apart, and before it passes a signal on). A process
made and orphaned between two looks belongs to launchd at once: a daemon's `( setsid cmd & )`, a quick double fork.
It outlives the stop and the daemon's death. The review of the Mac run reproduced it with
`( setsid sh -c 'exec sleep 300' & ); sleep 300`.

To narrow it: watch every remembered pid with kqueue (`EVFILT_PROC`, `NOTE_FORK`) and look again on each fork, so a
child is seen before its parent can end. Not checked yet: whether a ptrace attach on XNU reparents the traced
process to the tracer; if it does, a plugin's debugger could bring one of the person's own processes into what the
shim remembers. Skip traced processes (`P_LTRACED`) when remembering.
