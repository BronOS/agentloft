# 0006. The daemon outlives the UI; quitting is configurable

Status: accepted (2026-12-15, brainstorm). Its "the next launch starts fresh" after a stop is superseded by ADR 0023:
the next start restores the layout, as after any restart.

## Context
cc-cockpit kills every session on quit and resumes Claude tabs at start; shells, builds and dev servers are lost.

## Decision
The daemon is a user service (launchd agent, systemd user unit), started at login or by the app. Owner's answer:
"i agree with option 1, but can 'keep sessions alive' on close be configurable?" So a setting, "When the app quits":
keep sessions running (default) or stop all sessions (sessions end, the daemon exits, the next launch starts fresh).
Closing windows never stops anything. "Stop agentloft and all sessions" is always available.

## Alternatives
- The app owns the daemon as a child (v1's behaviour).
- The app owns it with an opt-in detach (two lifecycles).

## Consequences
Builds, dev servers and agent turns survive the UI; a server is a daemon with no desktop. Updating the daemon still
restarts ptys (agents resume, shells reopen fresh). The UI must make running work visible after a quit.
