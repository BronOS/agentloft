# 0049. The desktop app connects over SSH with the system's own `ssh`

Status: accepted (2026-12-24, Step 3.6; approved by Oleg). Replaces the SSH rule in `docs/v1-invariants.md`. Extends
ADR 0048.

## Context
Somebody with SSH to a server has a safe way in already, and should not have to open a port or paste a link. cc-cockpit
had an SSH client of its own and never ran the system's, because a config and a shell would read words from outside.

## Decision
- **The app runs the system's `ssh`.** The person's config, agent, hardware keys and jump hosts work as in their
  terminal.
- **What is typed is checked** against what a user's and a host's name are made of, and passed as an argument after
  `--`. No shell on this computer sees it. The server's command is fixed text.
- **One `ssh` for each server** carries the tunnel and the server's end, `aloft tunnel`, which says the daemon's port,
  makes a one-time link, and lasts until the app's end closes. Two commands sharing a connection would need something
  that Windows's `ssh` is not known to have.
- **The page's address is `http://<name>.localhost:<port>`.** The front door lets in any one name before `.localhost`, on
  any port, at loopback, and counts it as elsewhere. No website can have such a name, and every browser rule there
  (exact origin on a POST and a WebSocket) stays.
- **The port here is kept with the server**, since a page's storage belongs to it. While the tunnel is down nothing of
  that page's session goes there, as another program may have the port.
- **`ssh`'s questions go to the app's own page** through `SSH_ASKPASS`, which is the app's `aloft`. The answers are kept
  nowhere. A password typed into the form is given only to a question that names that user and host.
- **A dropped connection is made again by itself.** One that has to ask, or was refused, waits for a click.

## Alternatives
- **An SSH client of our own** (not chosen): the config, agents, hardware keys and jump hosts to build again, and
  security fixes to follow.
- **`localhost` with the tunnel's port** (not chosen): the daemon would take the person for one who sits at the server.
- **A public URL set on the server** (not chosen): a setting to change for each client.

## Consequences
The person's SSH config can stop a connection, for example with a port it opens that is taken already; the app shows
`ssh`'s own words. A password is asked for at each connection until agentloft can use the system's keychain.
