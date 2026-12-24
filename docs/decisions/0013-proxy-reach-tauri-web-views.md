# 0013. Proxy reach and Tauri web view hardening

Status: accepted (2026-12-15, open questions round). The desktop is Electron since ADR 0022: the web view rules below
hold for its `WebContentsView`s, with no preload or bridge in place of "no Tauri IPC". Amended by ADRs 0041 (no port
proxy before Step 3.6), 0042 (a `<webview>`), 0046 (no pinned certificate) and 0043 (files, and folders outside the project).

## Context
ADR 0002 makes the daemon proxy local files and ports. The proxy reaches the daemon host's own services, so who may
use it and what it may reach needs limits. Tauri shows proxied and external pages in native web views.

## Decision
- **Proxy reach (E1):** only ports opened by the person or an agent (`aloft browser open`); guests only ports shared
  with them explicitly; loopback only (never the LAN, never the daemon's own port); files only inside the project
  folder (symlinks resolved and checked, `.git` refused, v1's outside-files rule); HTTP and WebSocket only.
- **Tauri web views (E2):** no Tauri IPC or capabilities for page content; certificate errors rejected, no
  click-through; no `file://` navigation; new windows open in the system browser; downloads go through the save gate;
  JS dialogs, file choosers and auth prompts allowed (a person is at the screen).
- **Remote rows (E):** the desktop's remote picker stays (foundations §1), so all eight v1 remote-server rules and
  the guest certificate pin carry over.

## Alternatives
- v1's behaviour for web views: reject certificate errors, cancel login prompts, file choosers and print (v1 streamed
  off-screen pages with nobody at the screen).

## Consequences
The proxy is not a general local port forwarder. The detailed remote rules are decided in the Step 3.6 design.
Foundations §3 and §1.
