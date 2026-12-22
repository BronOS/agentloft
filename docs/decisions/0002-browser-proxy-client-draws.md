# 0002. The Browser: a proxy, the client draws

Status: accepted (2026-12-15, brainstorm). Amended by ADR 0041 (ports load directly until remote access) and ADR 0042
(the desktop draws them in a `<webview>`).

## Context
The Browser shows the person what an agent points at: a mock-up, a local file, a dev server. These live on the
daemon's machine. cc-cockpit's server mode rendered them in off-screen Chromium and streamed JPEG frames: its most
complex subsystem (input router, fuzz tests, hung-navigation kills, frame budget) and Chromium's memory on the server.

## Decision
The daemon proxies its local files and ports, each port on its own origin. The client draws: Tauri in a native child
web view, the web client in an iframe, or a new tab when the page refuses framing. External `https://` pages load
directly in the client. No streamed web views; no Chromium on the server.

## Alternatives
- Keep streaming (exact for anything the server reaches; Chromium and the complexity stay).
- No in-app browser (links open in the person's own browser).

## Consequences
Proxy edge cases to handle: dev-server hot reload over WebSockets, apps that check `Host` or `Origin`, absolute
redirects. A page that forbids framing cannot sit inline in the plain-browser client.
