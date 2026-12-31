# 0051. An install lives in `versions/`, and travels over the one SSH connection

Status: accepted (2026-12-24, Step 3.6; Oleg). Builds on ADRs 0049 (SSH) and 0050 (releases). ADR 0080 changes when an
update is offered.

## Context
Somebody who has only the desktop app needs a daemon here and, later, on a server. The service ran the daemon from
wherever `aloft` was, so from inside the app: moving or updating the app would break it. For a server without
agentloft the app could only say so.

## Decision
- **One place, here and there**: `<data>/versions/<version>/`. `aloft service install` run from an unpacked release puts
  it there first. A version's name is its number and its commit, in the package's `VERSION`.
- **One SSH connection for all of it.** The server's command says what the server is, waits for the package on its
  input, installs it and goes on as the tunnel's end. A password is typed once, and the server needs no internet.
- **Nothing outside the home folder, and no `sudo` but for one setting**: that agentloft and its agents stay after
  logout (`loginctl enable-linger`), as people expect. Where the account may not set it itself (no polkit: Amazon Linux,
  a bare Arch) and `sudo` asks for no password, `sudo -n` sets it. Otherwise the app
  asks for sudo's password, sends it once over the same connection, on the command's input, and keeps it nowhere; an
  account that may not use `sudo` gets the command to pass on.
- **The app installs its own version, never "the latest"**, and knows the sha256 of each package. It carries the one for
  its own platform and downloads another from this repository's releases, once.
- **An older agentloft is known by what it cannot do** (`aloft tunnel --needs N`), not by its version. An update is
  asked for, with the warning that programs in its tabs stop.
- **Linux servers only for now** (Oleg): glibc 2.28 or newer, with systemd. A Mac as a server waits until one is tried.

## Alternatives
- **The server downloads it** (`curl … | sh`): needs internet there, and trusts whatever answers.
- **`scp`, then `ssh`**: a password for each connection.
- **A system package**: needs `sudo`.

## Consequences
The app needs its packages and their sums beside it when it is packed, and a release published under its version's tag.
A daemon that is newer than the app is left alone. Going back to an older version is not offered: the store's
migrations only go forward.
