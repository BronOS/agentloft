# 0049. The desktop app connects over SSH with the system's own `ssh`

Status: accepted (2026-12-24, Step 3.6; approved by Oleg). Replaces the SSH rule in `docs/v1-invariants.md`. Extends
ADR 0048.

## Context
Somebody with SSH to a server has a safe way in already, and should not have to open a port or paste a link.
cc-cockpit had an SSH client of its own and never ran the system's, because a config and a shell would read words from
outside.

## Decision
- **The app runs the system's `ssh`.** The person's config, agent, hardware keys and jump hosts work as in their
  terminal.
- **What is typed is checked** against what a user's and a host's name are made of, and passed as an argument after
  `--`. No shell on this computer sees it. The server's command is fixed text.
- **One `ssh` for each server** carries the tunnel and the server's end, `aloft tunnel`, which says the daemon's port,
  makes a one-time link, and lasts until the app's end closes. Two commands sharing a connection would need something
  that Windows's `ssh` is not known to have.
- **The page's address is `http://<name>.localhost:<port>`.** The front door lets in any one name before `.localhost`,
  on any port, at loopback, and counts it as elsewhere. No website can have such a name, and every browser rule there
  (exact origin on a POST and a WebSocket) stays.
- **The app itself holds that port**, the same one for each server from run to run, since a page's storage belongs to
  it. `ssh` listens on a socket in a private folder, and the app passes on to it. So no other program can take the
  port between two connections, and nobody gets through while the tunnel is down.
- **The sign-in is for one installation.** `aloft tunnel` says which one it is (`network.get`'s `installId`). A name
  that leads to another one later is refused, before any page of it loads.
- **`ssh`'s questions go to the app's own page** through `SSH_ASKPASS`, which is the app's `aloft`. The answers are
  kept nowhere. A password typed into the form is given only to a question that names that user and host, and to none
  when the SSH config goes through another host.
- **A dropped connection is made again by itself.** One that has to ask, or was refused, waits for a click.

## Alternatives
- **An SSH client of our own** (not chosen): the config, agents, hardware keys and jump hosts to build again, and
  security fixes to follow.
- **`ssh` listening on the port itself** (built first, changed after the review): between two connections any program
  on this computer could take it and read the page's sign-in.
- **`localhost` with the tunnel's port** (not chosen): the daemon would take the person for one who sits at the
  server.
- **A public URL set on the server** (not chosen): a setting to change for each client.

## Consequences
The person's SSH config can stop a connection, for example with a port it opens that is taken already; the app shows
`ssh`'s own words. Setting a server's agentloft up anew needs Remove and Connect. A Windows client would have to give
`ssh` a second port in place of the socket. A password is asked for at each connection until agentloft can use the
system's keychain.
