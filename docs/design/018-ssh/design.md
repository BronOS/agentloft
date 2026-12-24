# Design: connecting over SSH

Approved by Oleg on 2026-12-24, with the mock-up (`docs/ux/screens/reach.html`, "Over SSH"). Follows `brief.md`. The
decision is ADR 0049.

## The connection

`desktop/src/main/ssh.ts` holds the rules as plain functions, `tunnels.ts` runs `ssh`.

1. The app takes a port here (21000 to 28999, below what systems hand out), keeps it as long as it has the server, and
   runs `ssh -L <a private socket>:127.0.0.1:7433 -- you@my-server <the server's command>`. What comes to the port
   goes on to the socket, only while the tunnel is up.
2. The server's command looks for `aloft` in the data folder's `bin/`, on the PATH and in the usual folders, and runs
   `aloft tunnel --link`. That prints one line of JSON (the daemon's port, its installation's id and a one-time link,
   or what is wrong) and stays until its input closes. Lines around it, from a login script, are skipped.
3. If the daemon there listens on another port, `ssh` is run once more with that one. No passphrase or password is
   asked for twice; a one-time code is.
4. The app opens `http://my-server.localhost:<port>/open#…` in a hidden window and goes on as with a pasted link.

The daemon's list (`daemons.json`) keeps the server, its port, the way to sign in, the key file's path and the
installation's id. No secret.

What the person's SSH config says stands, except for what would take the connection out of this command's hands: a
shared connection, a command of the config's own, and agent and X11 forwarding are off.

## States

| State | When | The window |
|---|---|---|
| connecting | The app starts, or the first second after a drop | "Connecting to …"; after a drop its own page, reconnecting |
| up | | The project |
| lost | The try after a drop failed | "The connection to … was lost". Tried again after 5, 10, 20, then every 30 s, and when the computer wakes |
| asks | `ssh` would have to ask, or was refused | "… needs you to sign in again", with Connect |

- A frozen connection is noticed after about 15 s (a check every 5 s, three missed).
- With a password the app does not even try by itself. A refusal is not tried again: some servers lock out who knocks.
- A daemon that does not answer through a tunnel that is up may have moved to another port: after about 30 s the
  tunnel is made again. If that would ask something, the window says so and shows Connect.

## Questions

`ssh` runs `aloft` as its askpass program, which passes the question over a socket in a private folder. The app's page
shows it: a new server's key, a passphrase, a password, a one-time code, a yes or no, or a notice (touch your security
key). The host whose key is asked about is named as `ssh` names it, since it may be a jump host. What a server words
itself is shown as it is, with `ssh`'s `(you@box)` before it. Questions appear only while the person is connecting
from that page, never by themselves. Closing the page gives up.

## Not built

- Installing or updating agentloft on the server: `../019-install/`.
- Keeping a password (the keychain), an Edit for a server (remove it and connect again), a list of names from the SSH
  config.
- SSH's own host certificates and so on need nothing: `ssh` does them.
