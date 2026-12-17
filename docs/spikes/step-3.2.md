# Step 3.2: machine checks (typing, microphone, memory, latency)

The numbers behind Step 3.2's desktop app, and how each was taken. Each row says what was run and what it printed. A
failed row stays failed: nothing was re-run until it passed. A row not run yet says why.

## Linux

Machine: AMD Ryzen 9 9955HX, NVIDIA GeForce RTX 5070 Ti, Arch (Omarchy), kernel 7.3.6, Hyprland 0.57.2 (Wayland),
fcitx5 with the US keyboard only, PipeWire. Builds: the daemon and bench in release, the app from `desktop/dist`
(Electron 45.8.1).

| Check | Command | Result |
|---|---|---|
| Echo p99 < 10 ms, ping under a flood < 50 ms, 11 terminals open (the daemon) | `target/release/agentloft-bench --terminals 11 --echo-p99-ms 10 --flood-ping-p99-ms 50` | **pass**: echo p99 0.37 ms (p50 0.27), flood ping p99 0.20 ms (p50 0.14), idle rss 13.4 MB |
| The same with 1 terminal, for comparison | `target/release/agentloft-bench --echo-p99-ms 10 --flood-ping-p99-ms 50` | pass: echo p99 0.40 ms, flood ping p99 0.22 ms, idle rss 11.1 MB |
| Key to paint in the window, 11 terminals open | `node scripts/machine.mjs latency` (real keys with wtype, a visible window) | **no result**: run in a quiet slot on 41b9b7d (Wayland, then `AGENTLOFT_X11=1`), and all 280 keys failed both times: with fcitx5 running (keyboard-us), every key arrived remapped: `wtype` sends key codes from a keymap of its own, and they were read with the US keymap ("abc" arrived as ESC 1 2, Ctrl+C as ESC), so the page never saw the keys it was timing. A measuring problem, not the app's. Needs another driver (see below) |
| The same, offscreen with Playwright's keys (a check of the tooling, not the measure) | `node scripts/machine.mjs latency --synthetic --keys 300` | p50 2.6, p90 10.5, p99 27.1, max 33.6 ms over 280 keys, 0 missed; median stages: dispatch 0.3, to send 0.2, to echo frame 1.2, to parsed 0.2, to paint 0.8 ms. Offscreen frames are not a display's: not the gate |
| Dead keys, Ctrl keys and Russian arrive once and unchanged, in a tab | `node scripts/machine.mjs typing` (wtype through `scripts/type-linux.sh`, only while the window has the keyboard) | **no result**: run in a quiet slot on 41b9b7d, Wayland and `AGENTLOFT_X11=1`; all 9 steps failed the same way both times: with fcitx5 running (keyboard-us), every key arrived remapped: `wtype` sends key codes from a keymap of its own, and they were read with the US keymap ("abc" arrived as ESC 1 2, Ctrl+C as ESC). The focus guard held: nothing was typed outside the window. Needs another driver (see below) |
| An IME word | | **not checked**: fcitx5 here has no input method engine, only the US layout |
| In a pane and an overlay | | **not run yet**: needs the splits and overlays in the client |
| The microphone probe hears sound; a denial is never silent | `node scripts/mic-probe.mjs` | **not checked: no input device**. PipeWire lists no Audio/Source node. Before that pre-check, the probe ran in a tab of a daemon started by the user manager and failed loudly with the tab's own words: `stream node 84 error: no target node available` (exit 1) |
| Memory with 1 and 2 idle windows | `node scripts/machine.mjs memory` (offscreen) | 1 window: 607.5 MB over 4 processes (Browser 165.5, GPU 229.2, Utility 92.2, Tab 120.6); 2 windows: 733.1 MB over 5 (Tab 241.9: about 121 MB per window). The daemon: 18.4 MB. Working set counts shared pages in each process, so the totals overstate; offscreen, the GPU process uses software drawing. Reported, no gate |
| Wayland, XWayland (`AGENTLOFT_X11=1`) and the GPU | | **started**: the app opened and drew under both in the quiet slot; the keys arrived remapped under both (above). No screenshots or GPU numbers taken |

## macOS

Not run: this machine is Linux. The driver (`desktop/driver/`) types into the app's window on a Mac;
`scripts/mic-probe.mjs` starts the daemon as a launchd agent there and records with `scripts/mic-probe.swift`.

## How

- `bench --terminals N` opens N - 1 idle shells before measuring, each attached by one watcher connection that keeps
  taking their frames; each measure then opens its own terminal.
- `scripts/latency.js` is added to the page by Playwright (`addInitScript`), never shipped. It wraps the page's
  WebSocket to see the `terminal.input` that leaves and the binary frame holding the echo, then a task and an animation
  frame later takes the paint time. One key is in flight at a time, into `cat`; `scripts/stats.mjs` counts a missed
  key as infinitely slow.
- `scripts/machine.mjs` starts a throwaway daemon (a new 0700 folder under `/tmp`, `HOME` inside it, a free port)
  and the built app, as the e2e fixture does. Memory is `app.getAppMetrics()` through `app.evaluate`: the median of
  five samples a second apart, after 3 s idle.
- `scripts/mic-probe.mjs` starts the daemon in a transient unit of the user manager with `AGENTLOFT_SERVICE=1` (as the
  service would), records one second with `pw-record` in a tab, and reads it through a FIFO: only the peak is kept.

### The visible key checks need another driver (Linux)

With fcitx5 running, `wtype` keys arrive remapped, the same way in the app under Wayland and under XWayland: wtype sends
key codes from a keymap of its own, and they are read with the US keymap (the bytes match: a, b, c are codes 1, 2, 3 in
wtype's keymap, and Esc, 1 and 2 in the US one). Real keyboards are not affected: their codes and the keymap agree. Two
ways to get the numbers in the next quiet slot:
- quit fcitx5 during the slot and start it again after, then run the same `wtype` checks as they are, all steps
  including Russian and the dead keys; or
- inject at the kernel (`ydotool` via /dev/uinput, as a physical keyboard): the ASCII, Ctrl and latency steps are
  valid; Russian and the dead keys need a layout with them, and this machine has only keyboard-us.
Either way, the run first types into a plain terminal window for a few seconds as a control.
