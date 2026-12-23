# 0041. Dev servers load at their own address while the client is on the daemon's machine

Status: accepted (2026-12-22, Step 3.5; Oleg approved the Browser's design). Amends ADR 0002 and ADR 0013's proxy
reach: the proxy for ports, and sharing a port with a guest, come with remote access (Step 3.6).

## Context
ADR 0002 puts a proxy between the Browser and a dev server, so a remote client can see it. Until Step 3.6 the daemon
listens on loopback only, so every client is already on the machine the server runs on. A proxy there changes the
page's origin: an API on another port that allows `http://localhost:5173` refuses the page.

## Decision
- The client loads a port on this machine at its own address (`http://localhost:<port>`). Live reload, cookies and
  calls to other ports work as in any browser.
- Local files still come from the daemon, on a `localhost` port per folder (ADR 0043).
- A guest sees that a page is open, never its content, until the proxy exists.

## Alternatives
- **The proxy now** (not chosen): it breaks such apps, and there is no second machine to test it from.
- **Each page on `<name>.localhost`** (not chosen): in a frame it got no cookies in Chromium or WebKit (probed on
  Linux, 2026-12-22), so logins would not work.

## Consequences
Step 3.6 builds the proxy for remote clients and guests, under ADR 0013's rules, which stand for it. `localhost` ports
share cookies, as in any browser.
