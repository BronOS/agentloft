# 0004. Plugin processes: the plugin declares its scope

Status: accepted (2026-12-15, brainstorm). Refined by ADR 0026: the project fence is the daemon's, per call, so an
app-scoped plugin may also declare project files; project scope still means a process and a data folder per project.

## Context
cc-cockpit ran one plugin host per project window: memory grew with every window and app-wide state needed main as a
broker. Deno's permissions can fence a process only to the folders it is given.

## Decision
The manifest declares `scope`. `app`: one process per machine, the project passed per call (account plugins: mail,
Jira, Inbox, Speak). `project`: one process per open project, file access fenced to that project's folder (editor,
files, Reviewer). Lazy start, idle stop.

## Alternatives
- One process per plugin machine-wide (no fencing between projects; restarts when the folder set changes).
- One per (plugin, project) as in v1 (memory grows plugins × projects; app data needs a broker).

## Consequences
Memory grows with plugins, not plugins × windows; fencing applies where files are involved. Two lifecycles to build.
A plugin that needs both kinds of state picks one or splits in two.
