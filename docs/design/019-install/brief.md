# Brief: installing agentloft from the app, here and on a server

Draft, 2026-12-24, to agree with Oleg. The last part of Step 3.6. Comes after `../018-ssh/` (connecting to a server that has
agentloft already) and ADR 0050 (the packages).

## The problem

Somebody who has only the desktop app needs a daemon: first on this computer, later on a server. For a server the app now
says "Install it there first", and there is nothing to install it from.

## Agreed so far

- The app carries the package for its own computer, so the first install here needs no download.
- For a server of another kind the app downloads the package, checks it, and copies it over SSH. The server needs no
  internet.
- Packages are in a public GitHub repository that holds nothing else. The code stays private.
- Windows: WSL 2 is required, used from a browser; a native app later (`docs/backlog/windows-client.md`).

## What the person sees

- **This computer**: the welcome screen as it is.
- **A server without agentloft**: after Connect, in place of today's error, "my-server has no agentloft. Install it there?
  It goes into your home folder and starts by itself." Install, or Cancel. Then the steps as the first start shows them:
  download (only when needed), copy, start, sign in. The project window opens.
- **A server with an older agentloft that this app cannot use**: "Update it there?", and that programs running in its tabs
  stop, while agents resume.
- **A server where it cannot stay on after logout**: it is installed and works, and the app says that it stops when you
  log out, with the one command that an administrator runs to change that.

## How

- **One SSH connection for all of it**, so a password is typed once. The server's command says what the server is and that
  agentloft is missing, and waits. On Install the app sends the package through the same connection; the command unpacks
  it, starts the service, and goes on as the tunnel's end.
- **One place, here and there**: `<data>/versions/<version>/`, with the service on the one in use. Today the service here
  runs the daemon from inside the app, so moving or updating the app would break it.
- **No `sudo`.** Nothing outside the person's home folder.
- **Checked twice**: the app knows the sha256 of each package of its own version, and the server's end checks what arrived.
  An app installs its own version, never "the latest".

## Tried on 2026-12-24

Virtual machines with the official cloud images, an ordinary account without `sudo`, the package of ADR 0050:

| | Installed, started, link made | Goes on after logout | Back after a reboot |
|---|---|---|---|
| Ubuntu 22.04 | 1.6 s | yes | yes |
| Ubuntu 24.04 | 4.1 s | yes | yes |
| Debian 12 | 1.6 s | yes | yes |
| AlmaLinux 9 | 1.6 s | yes | yes |
| Ubuntu 24.04, minimal image | 2.0 s | **no**: it has no polkit, so `loginctl enable-linger` is refused | not tried |

- All of it went through one `ssh`. The times are over this computer's own network; 53 MB takes longer on a real one.
- The data folder has to be made with mode 0700, or the daemon refuses to start.
- Rootless containers cannot stand in for a server here: their login service does not work.

## Not known yet

- A Mac as the server: whether a login item can be started over SSH with nobody logged in at its screen.
- ARM servers over SSH (the package itself starts there; GitHub's check).
- Whether macOS stops a daemon copied this way for want of Apple's signature.

## Not in this part

Installers for the desktop app itself (dmg, deb, AppImage) and its own updates; the keychain; uninstalling from the app
(`aloft service uninstall` there).

## To decide

1. Linux servers first, and a Mac as a server once it has been tried on a real one? (Proposed: yes.)
2. The public repository's name. (Proposed: `BronOS/agentloft-releases`.)
