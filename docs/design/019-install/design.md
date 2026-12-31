# Design: installing agentloft from the app

Approved by Oleg on 2026-12-24, with the mock-up (`docs/ux/screens/reach.html`, "Installing on a server"). Follows
`brief.md`. The decision is ADR 0051.

## On a server

1. The server's command (`remoteCommand` in `desktop/src/main/ssh.ts`) finds `aloft`, prints `aloftTunnel has <release>`
   and what the server is, and runs `aloft tunnel --needs N`. One too old for that prints its usage and exits 2.
2. With none, or one too old, the command prints `aloftTunnel missing|old <system> <machine> <C library> <systemd>` and
   waits. The app picks the package, or says why there is none for that server.
3. The app asks. A no closes the connection, and nothing there has changed.
4. The app sends `<size> <sha256>` and the package. The command puts it in `versions/.new.<pid>/`, checks it, unpacks it
   and runs its `aloft service install --restart`. A trap removes the folder whatever happens.
5. The command allows the service to stay after logout (`loginctl enable-linger`, or with `sudo -n` where
   that is refused). If `sudo` wants a password, it prints `aloftTunnel sudo ask|again <user>` and reads one line: the
   password, or nothing for "Not now". Then it says whether agentloft stays, and goes on as `aloft tunnel`.

`--restart` puts the new version beside the old one, points the service at it and restarts it. Once the new daemon
answers, the other versions are removed. If it does not start, the service's file and daemon are as before. A daemon
that runs outside the service is stopped first. A lock in `versions/` lets one install run at a time.

Cancel, or a connection lost, before the server has the whole package leaves nothing there. After that the install ends
by itself, and the next try finds it done.

## An update that is not needed yet

A server on an older release that still works with this app (ADR 0080). `offerFor` and `nextToAsk` in `update.ts` decide.

1. Once the tunnel is up and the person has a window there, the app's page opens over it with the question: which version
   is there, which comes, and what restarts. The window loads meanwhile. "Later" closes the page; the app asks again at its
   next start. "Update…" in the list of daemons (Settings, and the app's own list) asks the same at any time.
2. On a yes, a second `ssh` runs the same command, told to wait for a package whatever is there. It has no port of its own.
   `aloft tunnel` there first says its installation's id. Without it, or with another than the one the app knows, or with
   no release's version, nothing is sent. A server that has this version by now ends it too, as done.
3. The steps are those of an install. The tunnel is not touched: the page reconnects through it when the new daemon
   answers, and offers to load itself anew. If the download or the copy fails, nothing there has changed; if
   the new version does not start, the earlier one is started again, when it ran as the service.

## On this computer

The same `aloft service install`, from the package inside the app. "Only when I open the app" still runs the daemon
from the app itself.

## Packages

`desktop/src/main/packages.ts`. The app has a `packages` folder: a `.sha256` for every platform, and its own platform's
package. Another is downloaded from `releases/download/v<version>/` into the app's data, and its sum is checked at each
use. In a build from this repository the folder is `target/dist`; `AGENTLOFT_PACKAGES` and `AGENTLOFT_RELEASES` name
others, never in a packed app.

`.github/workflows/release.yml` makes a **draft** release of the Linux packages from a `v*` tag; the Mac's are made on the owner's Mac (`docs/releasing.md`). Publishing it is done by hand.

## What the page shows

The steps as they go, from `installing.ts`: download (only when needed), copy, start, sign in. The end is told on the
same channel as the steps, since the answer to the page's own call may overtake them. Try again takes the yes as given.
A known server that has lost its agentloft is not installed again from its window: that would be another installation.

## Not built

- The app's own installers for Linux (deb, AppImage), which fill its `packages` folder.
- A Mac as the server. Uninstalling from the app: `aloft service uninstall` there.
