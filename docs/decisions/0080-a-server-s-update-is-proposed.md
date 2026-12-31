# 0080. The app proposes its version to a server that runs an older one

Status: proposed (2026-12-31). The owner asked for the update to be offered; the choices below are not reviewed by him yet.
Changes one point of ADR 0051: when an update is offered.

## Context
After an update of the app, this computer's own daemon is asked about at the next start. A server the app installed on was
offered an update only when its `aloft` could not do what the app needs (`--needs N`). That happens seldom, so a server
stayed on its first version for good, with nothing in the app to change it.

## Decision
- **The server says which release it has**, with each connection: the command the app sends reads the `VERSION` beside the
  `aloft` there. So servers installed by earlier versions say it too.
- **The app asks when the person has a window on that server**: an older version there, on a system this app can install
  on. Never over a newer version, another build of the same version, or a build that is no release.
- **Once for each start of the app.** "Later" keeps nothing on disk: the app asks about this computer's daemon at each
  start as well, and a start is when a restart there disturbs least. By hand it is in the list of daemons at any time.
- **The update has a connection of its own**, beside the tunnel. The window goes on while the package travels, and
  whatever goes wrong, the tunnel is still there. It costs a password typed once more, for who uses one.
- **It goes only to the installation the app signed in to**, which says its id and an older release over that very
  connection. A server that says neither (the name leads elsewhere by now, agentloft was removed) gets nothing.
- **What cannot do what the app needs is still updated first** (`--needs N`, ADR 0051): without it there is no window.

A daemon reached by its address cannot be updated from here: the app has no way to run anything there. The list says that it
is older when its protocol is.

## Alternatives
- **Update through the tunnel's connection**: a failure would take the window with it.
- **Remember "Later" until the app's version changes**: one click on a busy day, and the server is old for weeks.
- **`aloft tunnel` says its version**: the servers there are now would not.

## Consequences
When the new version does not start, `aloft service install --restart` starts the earlier one again, if that ran as the
service. One that somebody started by hand was stopped first and stays stopped: how it was started, with which
environment, is not known, and what an SSH session starts may end with it.

A server that updates itself, or that another app has updated, is found current by the update's own connection, and nothing
is sent. A version is never taken back: the store's migrations only go forward.
