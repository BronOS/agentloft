# Step 3.6, SSH: the report

The desktop app connects to a server over SSH (`docs/design/018-ssh/`, ADR 0049). Built and checked on Linux (OpenSSH
10.6), 2026-12-24.

## What was built

- Connect to another computer has two ways: Over SSH and With a link. Over SSH takes the server, a port, and how to
  sign in: the person's own SSH setup, a key file or a password.
- `aloft tunnel`, the server's end; `aloft` as the askpass program of the app's `ssh`; the front door's rule for a
  tunnel's name; `installId` in `network.get`.
- `desktop/src/main/ssh.ts` and `tunnels.ts`, and the states of a window whose connection is gone.

## The review

One review of the whole change by another model (`gpt-6.2-sol`, high) made 12 findings. All were taken: the app holds
the port itself, a server is known by its installation, a password never goes out by itself through a jump host, a
server's words cannot look like a question of `ssh`'s, the host asked about is named, Cancel works at every point, a
question is not lost when Connect is pressed in a second window, and five smaller ones.

A check by hand of a daemon that moves to another port found two mistakes in the first fix: a new server's key counted
as a question, so the tunnel was not made again; and with a passphrase the window had no way on. Both are fixed.

## What was checked

- Against a real `sshd` on this machine (`desktop/e2e/ssh.spec.ts`): a name from the SSH config, a new server's key, a
  key with a passphrase, another port, a refused key, a stopped daemon, no agentloft, an old one, a changed key, a
  restart of the app, a dropped connection, Remove.
- Against a stand-in `ssh` (`desktop/test/tunnels.test.ts`): what is asked and when, retries, Cancel, the port,
  another installation.
- By hand: a password against `sshd` in a container (right, wrong then right, wrong three times); a frozen connection,
  noticed after 14 s; a daemon that moves to another port under an open window, back after 33 s.

## The suites, on Linux

- `cargo test` 1797 passed, 3 ignored; clippy and fmt clean.
- Desktop: unit 102; e2e 58, 1 skipped.
- Client: unit 766; e2e in Chromium 348, 9 skipped, and in WebKit 210, 10 skipped.
- SDK 244, and 1 known gap (`docs/backlog/osc8-hyperlinks-not-in-snapshot.md`).

## Not checked

- macOS's `ssh`, and a server on macOS.
- A real network, a real second computer, waking from sleep. (The owner connected from the app to this machine's own `sshd`.)
- Two-factor sign-in, hardware keys and jump hosts against real ones.
- Windows: not a client yet.
