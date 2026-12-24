# Step 3.6, first half: reaching agentloft from elsewhere, what was built and how it was checked

Built on 2026-12-23 and 24 on the owner's Linux machine, on the branch `design/017-remote`, by one Claude session
without a team. The owner approved the design with its mock-up on 2026-12-24.

## What was built

The design is `docs/design/017-remote/design.md`, with ADRs 0046 to 0048; `docs/remote.md` is for people.

- **The daemon's network settings**: listen address, port, allowed IPs, public URL, changed while it runs, with a test of
  the public URL. `aloft remote` and `aloft link` do the same in a terminal.
- **The front door** lets in its own origins only and tells here from elsewhere, each with its own limits.
- **Clients**: Allow a client with a QR code, a notice of each new one with Remove, and looks and keys kept by the client.
- **Settings in two parts**, "This app" or "This browser" and the computer's name.
- **The desktop app** starts with or without a daemon here, connects to other computers' daemons, and shows them in the
  project menu and in Daemons.

A bug from before this step is fixed on the way: the plugin index's address and the person's keys for plugins were never
written to disk, so a restart lost them.

## The reviews

Codex (`gpt-6.2-sol`, high) and a fresh Claude subagent (Opus) reviewed the branch. `281a7949` has the fixes. The most
serious:
- A change of the settings also cut connections that had come by the new ones (the end-to-end test hit it too).
- A page of another computer's daemon could quit the app at every start, and change the keys of all its windows.
- Connecting again to a daemon that had removed the app could fail and waste the link.
- A stale approval could undo a stricter setting made meanwhile.

Not changed:
- For a moment while the listen address changes, `localhost`'s port is free (backlog:
  `localhost-port-free-for-a-moment-during-a-listen-change.md`).
- The test of the public URL calls whatever address the owner typed, and an owner's client elsewhere sees the addresses
  of open pages: an owner's client can do more than either in a terminal.
- A page on another computer's daemon can reach web addresses on this computer's network, as in any browser.

## Checks, on Linux only

| Suite | Result |
|---|---|
| `cargo test` | 1793 passed, 3 ignored (2 of them run by others, in a namespace) |
| clippy | clean |
| SDK | 244 passed, 1 todo |
| client unit | 766 passed |
| Chromium e2e | 348 passed, 9 skipped |
| WebKit e2e (podman) | 210 passed, 10 skipped |
| desktop unit, e2e | 80 passed; 54 passed, 1 skipped, and one test added after it |
| bundled plugins | Claude 41, Codex 35, Latest reply 70 and 27, Agents 26 and 6 |
| `deno-host` | 57 passed |
| `scripts/test_check_agent_clis.py` | 59 passed |
| bench | gates pass: idle 18.7 MB, echo p99 0.37 ms (0.41 ms with a busy plugin), flood ping p99 0.19 ms |

Goal 30 runs in both engines: a browser under another name, over plain HTTP and through an HTTPS proxy of the test's own
that behaves as Caddy did. Listening on more than loopback is tested in a network namespace. By hand, on loopback: real
nginx and Caddy in containers. With the lines in `docs/remote.md` the test of the public URL says "Works"; a bare
`proxy_pass` is told that it changes the host name.

## Not checked

- macOS: every suite, the firewall's question, the title bar of windows on another computer, the notification.
- Safari itself, a phone, two real computers, cloudflared, Tailscale.

## Worth knowing

A listed daemon with no window open is watched by one hidden page, so the project menu can say who needs the person.
That costs one page's memory for each.
