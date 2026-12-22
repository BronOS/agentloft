# 0022. The desktop shell is Electron, not Tauri

Status: accepted (2026-12-16, before the Step 3.2 shape). Replaces the Tauri choice that foundations §1 made before
the ADRs began; carries ADR 0013's web view rules over to Electron (that ADR's Status says so). Amended by ADR 0042:
Browser pages show in a `<webview>`.

## Context
Foundations §1 chose Tauri for the desktop: a Rust frame around the web client, drawn by the system's web view. That
web view is a different engine on each system: WebKit (WKWebView) on macOS, WebKitGTK on Linux, Chromium (WebView2)
on Windows. The e2e plan followed from it: Playwright in WebKit, standing in for WKWebView.

Moving development to an Arch Linux machine (Omarchy: Hyprland on Wayland, an NVIDIA card) showed the cost:
- Playwright's WebKit is built for Ubuntu and does not start on Arch. It is not WebKitGTK anyway, so on Linux no test
  ran in the engine the app would ship.
- WebKitGTK on NVIDIA and Wayland is where Tauri apps most often draw blank windows or flicker; the usual workarounds
  turn off parts of its GPU drawing. For a terminal that redraws constantly, that is the riskiest place.
- The Step 2 typing spike proved WKWebView on macOS only. Nothing ran in WebKitGTK.

v1 (cc-cockpit) is Electron and works on the owner's Macs and on this Linux machine. Most of v1's Electron trouble came
from Electron being the server too (headless start on Linux, start-up switches, re-exec; `docs/v1-invariants.md` drops
those rows). In v2 the Rust daemon does that work: the desktop is only a frame around the web client.

## Decision
The desktop app is Electron: one Chromium on every system.

- **What it does** is unchanged from foundations §1: a window per project loads the web client from the local daemon
  or a remote one, plus menus, notifications, Dock or tray, file drops, the keys a browser keeps (Ctrl+Tab, Cmd+W),
  the token file for the local daemon, and starting the daemon when it is not running.
- **The web client gets no Node.** Its windows run with `contextIsolation`, `sandbox` and no `nodeIntegration`; a
  preload exposes a small typed bridge (the native extras above) and nothing else. The same holds when the window
  shows a remote daemon's client.
- **Browser pages** (ADR 0002, proxied or external) show in a `WebContentsView` with no preload and no bridge, under
  ADR 0013's rules: certificate errors rejected, no click-through; no `file://` navigation; new windows open in the
  system browser; downloads through the save gate; JS dialogs, file choosers and auth prompts allowed.
- **The frame is TypeScript**, beside the web client and the sdk. The daemon, `aloft` and the protocol stay Rust.
- **Windows** stays out of scope (foundations, non-goals), but the engine no longer blocks it.

## Alternatives
- **Tauri with the system web view** (the old choice): about a 10 MB app and less memory, but three engines to support,
  and WebKitGTK unproven on the hardware where it is most at risk.
- **Tauri with a bundled Chromium (CEF):** Chromium everywhere with a Rust frame. Experimental when last known;
  not checked, as Electron is proven on the owner's machines.
- **Electrobun, NW.js:** Chromium too, with smaller communities; nothing for this project that Electron lacks.
- **Wails, Neutralino:** the system web view again, in a language outside the stack.
- **Native apps per system** (Swift on macOS, GTK on Linux): the best feel and the least memory, but the interface
  written two or three times. The owner keeps it as a later option, not for the foundation.
- **The web client installed from Chrome as an app (a PWA):** almost no cost, but no token file, no daemon start, no
  native web views, and Chrome may keep shortcuts. A possible extra beside the app, not instead of it.

## Consequences
- The app costs Electron's fixed share: about 100 MB to download, roughly 150–300 MB of memory (to be measured in 3.2;
  the content costs about the same in any engine). Anyone who minds uses the web client in their own browser.
- Electron releases come every few months and carry Chromium's security fixes: the app follows them.
- Tests: e2e runs in Chromium, the app's engine, everywhere. WebKit stays in CI only, for Safari users of the web
  client (guests on a Mac or an iPad). Playwright drives Electron itself, so the desktop smoke test runs on macOS and
  Linux (`tauri-driver` had no macOS support).
- 3.2 replaces the Tauri frame in `desktop/` and checks typing in the Electron window (IME, dead keys, Cmd and Ctrl
  keys, echo latency) with the Step 2 key driver, on macOS and on this Linux machine.
- ADR 0017's updates ("the app and the daemon update together") apply to the Electron app; how it updates is decided
  with the release work.
- ADR 0003 stands: plugin backends run in the daemon's Deno hosts, not in the app's Node.
- Earlier ADRs that say Tauri (0002, 0008, 0010, 0012, 0014, 0017) mean the desktop app; foundations is edited in
  place.
