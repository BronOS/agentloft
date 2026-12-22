---
worth: later
where: desktop/src/main/pages.ts, daemon/src/browser/files.rs
added: 2026-12-22
---
# a local file's page can send data out by WebRTC

A file's page loads nothing from the internet (ADR 0043), but `RTCPeerConnection` is under no page policy: Chromium and
WebKit do not know CSP's `webrtc` directive. A page written to leak can put what it read into a STUN or TURN address.
It reads only its own root, never `.env` or `.git`.

Tried in the app: `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` stops UDP, but a TURN server over TCP is still
reached, so it was left out. What could work there: a session of its own for files' pages, with a proxy that leads
nowhere (not probed). It costs Back and Forward between a file and a site in one page. In a browser nothing can be done.
