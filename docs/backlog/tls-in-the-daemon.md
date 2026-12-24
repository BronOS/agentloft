---
worth: later
added: 2026-12-24
---
# TLS in the daemon itself

Step 3.6 leaves TLS out of the daemon: it speaks plain HTTP, and HTTPS is the job of what stands in front (a proxy, a
tunnel). Oleg, 2026-12-24: "the daemon itself should not know about TLS. This could be a feature in future."

What it would add: HTTPS without a proxy, for somebody who listens on their network directly. Over plain HTTP to another
computer a browser also has no `navigator.clipboard` and no `crypto.randomUUID`.

What was tried on Linux before it was dropped (2026-12-23 and 24):
- A self-signed certificate made by `rcgen`, served with `tokio-rustls` under axum, works in Chromium and Playwright's
  WebKit once the person accepts it (page, WebSocket, clipboard). Safari was not tried.
- An Electron window can accept exactly one certificate by its fingerprint (`setCertificateVerifyProc`), and refuses
  another.

Two kinds were designed: self-signed with a fingerprint to compare, and the owner's own files read again when they
change. The text is in the history of `docs/design/017-remote/design.md`, before "no TLS in the daemon".
