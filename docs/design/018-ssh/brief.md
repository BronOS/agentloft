# Brief: connecting to a server over SSH

Agreed with Oleg on 2026-12-24. Not a design: what and why, never how. Part of the second half of Step 3.6.

## Problem

The desktop app reaches another computer's daemon only when that daemon listens to the network or has a proxy in front.
Somebody who has SSH to a server already has a safe way in, and should not have to open anything or paste a link.

## Goals

- **Two ways to connect, side by side** (Oleg, 2026-12-24): over SSH, and with a link as today. A link is also for a
  phone, a browser, and a computer reached by its address.
- **Over SSH: the server, a port, and how to sign in**: the person's own SSH setup (the default), a key file they choose,
  or a password. No link to paste, no setting to change on the server, nothing opened to the network.
- **It is one more daemon in the list**, with everything that has today: windows, the project menu, Remove.
- **SSH's own questions are asked by the app** in plain words: a new server's key, a key's passphrase, a password.
  agentloft keeps none of the answers.
- **It comes back by itself** when the connection drops or the computer wakes, and says so in the window meanwhile.
- **It says what is wrong**: no such server, refused, not signed in, agentloft is not installed there, or not running.
- The daemon knows such a client is elsewhere.

## Non-goals

- Installing or updating agentloft on the server: next, on top of this.
- SSH from a browser or a phone; a list of tunnels to manage; a tunnel the person made by hand (public URL does that).

## Constraints

- One-time links, the smaller bridge and storage per daemon stay as they are (ADRs 0047, 0048).
- The front door stays exact. It gets one more kind of name, for tunnels, which no website can have.
- **The system's `ssh` is run** (Oleg, 2026-12-24). cc-cockpit had its own client and a rule never to do this. The
  person's config, agent, hardware keys and jump hosts then work as in their terminal, and its security fixes come with
  the system. What is typed is checked and never goes through a shell on this computer.
- Nothing here may rule out Windows as a client later: one `ssh` command for the tunnel and the sign-in, as Microsoft's
  build is not known to share a connection between two.
- No test touches the person's `~/.ssh`.

## What was probed

On Linux, 2026-12-24, OpenSSH 10.6, with a throwaway SSH server on loopback and keys of its own:
- Through `ssh -L`, `http://box.localhost:<port>` reaches the daemon once that name is let in. Plain `localhost:<port>`
  is refused (403), and so is any other name.
- One connection carries the tunnel and commands: the second command took 6 ms and asked nothing again.
- `aloft link` run over SSH answers with a link.
- `ssh` hands its questions (an unknown key with its fingerprint, a passphrase) to a program the app names.
- A program is not found over SSH unless it is in the system's folders: `aloft` has to be looked for.
- A frozen connection was noticed after 14 s, with a check every 5 s. A taken local port ends `ssh` at once.

Not probed: macOS's own `ssh`, a password, a second factor, a jump host, a real network.
