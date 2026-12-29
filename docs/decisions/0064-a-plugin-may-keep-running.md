# 0064. A plugin may keep running

Status: accepted (2026-12-28; Oleg approved the design of Inbox, `docs/design/022-inbox/`). Adds to ADRs 0004 and 0026.

## Context
A backend starts when something calls it and stops 60 s after the last thing that holds it. A source of Inbox has to fetch
mail, and Inbox has to count it and follow its sources, with every panel closed: nothing calls them then. A kept timer
(`ctx.timers.every`) starts a backend when it is due, but only one that ran before and asked for it, and what a backend
holds in memory between two of them is gone.

## Decision
`"keepRunning": true` in the manifest of an app-scoped plugin.

- Its one backend starts with the daemon, and when the plugin is switched on in a first project. It has no idle stop, and
  stops when the plugin is on in no project, or its next version no longer asks for it.
- Only for app scope: a project-scoped plugin has a backend for each project, and would keep all of them.
- The approval says it: "Runs all the time while it is on". An update that begins to ask for it is asked about again.
- It is a hold like the others. A crash is handled as for any backend that something holds: again after 1, 5 and 30 s, and
  the fourth within 5 minutes is `failed` until the person starts it. `aloft plugin status` names the hold.
- The daemon's start does not wait for it. Every other start goes on as before, and once the daemon begins to exit no
  backend starts any more.

## Alternatives
- A kept timer a minute: the backend starts and stops all day, its first run still needs a call, and an event of a source
  between two runs finds no Inbox (an event starts no backend).
- The daemon calls it now and then: a poll for every plugin, and each decides itself what "all the time" is.
- A page that is always open: it runs only while a window does.

## Consequences
Such a plugin costs its memory all the time (a Deno process), so it is for plugins that watch something, not for a faster
first call. It still has to be written for stops: an update, a restart, a project it is switched off in and a crash all end
the backend, and it starts anew.
