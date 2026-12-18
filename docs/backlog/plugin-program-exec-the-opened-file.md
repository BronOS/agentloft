---
worth: later
where: daemon/src/handlers/plugin/processes.rs, daemon/src/plugins/procs/
added: 2026-12-18
---
# a plugin's program is checked by path and then started by path

Before the daemon starts a program for a plugin it resolves the name and checks that the file is not inside a folder
the plugin may write (ADR 0026): the projects, the plugin's data folders and, since the security review of Step 3.3,
every folder a setting grants it for writing. The reaper then starts the program by that path again, so the file
checked and the file run are two lookups.

The security review asked for both halves; the fence was widened, this one was left: open the program once and
start that descriptor (`fexecve` on Linux; macOS has no equal, so there a check of the opened file's identity
against the one started). What would settle its worth: a way for a plugin to swap a file outside every folder it may
write, which nobody showed. A script with a `#!` line needs its path, which is why this is not a one-line change.
