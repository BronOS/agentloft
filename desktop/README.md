# desktop: the macOS typing spike

The Step 2 spike, in Tauri. Since ADR 0022 the desktop app is Electron: Step 3.2 replaces `src-tauri/`; the page, the
key driver and the scripts carry over where they fit.

One Tauri v2 window with one xterm.js terminal, to find out whether typing in WKWebView feels like a real terminal:
IME, dead keys, Cmd shortcuts kept in the app, Ctrl keys reaching the shell, and keystroke latency. A spike, not the
app: its own Cargo project outside the workspace (Tauri's Linux dependencies stay out of CI), macOS only.

- `src/`: the page (Vite, TypeScript), a static build bundled into the app. `main.ts` wires xterm.js 6 (exact pin,
  `addon-unicode11`, WebGL with a DOM fallback), `latency.ts` the per-key timing, `daemon.ts` the daemon transport
  over the sdk client (`@agentloft/sdk` is a Vite alias to `../sdk/src`), `stub.ts` a local echo used when no daemon
  is set, `selftest.ts` the page's own state report. The terminal pieces shared with the web client live in the sdk's
  `xterm/`: `apply.ts` (snapshots and resizes through xterm's write queue), `keys.ts` the Cmd shortcuts, `input.ts`
  what goes to the program, `viewport.ts` what fits the window. xterm.js's own answers to terminal queries are muted
  with the sdk's `muteQueries` (the daemon answers).
- `src-tauri/`: the shell. It reads the settings below from its environment and lets the page write its test files.
- `driver/`: the key driver, its own `.app`, which types real OS key events into the window.
- `scripts/`: `with-daemon.sh` (runs a command against a fresh daemon), `stats.mjs` (percentiles from a samples
  file), `check-keys.mjs` (the shortcut check).

## Build and run

Needs Node 24+, Rust, and Xcode's command line tools.

```sh
cd desktop
npm install
npm test                # the page's unit tests (node --test): shortcuts, latency matching, the stub, the daemon transport
npm run typecheck
npx tauri build --debug --bundles app      # → src-tauri/target/debug/bundle/macos/agentloft-desktop.app
```

Run the bundled app with its settings in the environment (it is a static build: no dev server):

```sh
APP=src-tauri/target/debug/bundle/macos/agentloft-desktop.app/Contents/MacOS/agentloft-desktop
$APP                                        # no AGENTLOFT_URL: the local echo stub
```

Against the daemon: `scripts/with-daemon.sh` builds the daemon from this repo, starts it on a fresh data folder (so a
one-off owner token), adds one project (`--dir`, default `$HOME`), runs the command with `AGENTLOFT_URL`, `AGENTLOFT_TOKEN` and
`AGENTLOFT_PROJECT` set, and stops the daemon (closing its terminals) when the command ends:

```sh
scripts/with-daemon.sh -- $APP                              # the login shell, in $HOME
scripts/with-daemon.sh --dir /tmp/x -- env AGENTLOFT_ARGV='["cat"]' $APP
```

The window keeps its terminal id in `sessionStorage`: a reload (or a lost connection, which reloads) attaches to the
same terminal again and redraws it from the daemon's snapshot.

`npx tauri dev` runs the same page from Vite's dev server instead, with reload on save.

| Variable | Meaning |
|---|---|
| `AGENTLOFT_URL`, `AGENTLOFT_TOKEN`, `AGENTLOFT_PROJECT` | the daemon's WebSocket URL, a token, and the project the terminal opens in; without a URL the page runs the local echo stub |
| `AGENTLOFT_ARGV` | a JSON argv instead of the login shell, e.g. `'["cat"]'` for latency runs |
| `AGENTLOFT_RENDERER` | `dom` forces the DOM renderer; otherwise WebGL, falling back to DOM |
| `AGENTLOFT_DESKTOP_TEST_DIR` | test mode: the page writes `samples.json` (raw per-key latency), `input-log.json` (every payload sent as input), `events.json` (every key, composition and input event the terminal's textarea saw) and `page-state.json` (renderer, window state, screen text, errors, `pressAndHold`) there |
| `AGENTLOFT_DESKTOP_SELFTEST` | with a test dir: type this many *synthetic* keys at start, snapshot the page (`fixture-*.png` with the stub: colours, attributes, CJK, emoji; `typed-*.png`), and against the daemon reload and check the screen is redrawn the same (`reloaded-*.png`, `reload.sameScreen` in `page-state.json`). A smoke test only: synthetic DOM events skip the native input path, and WebKit aligns their timers with frames, so they measure less than real keys |
| `AGENTLOFT_DESKTOP_SYNTH` | with a test dir: play a key scenario (`dead-key`: Option+e then x, Option+e then e; `hold-j`: j held about a second) into the app's own window as AppKit key events, then write `events.json` and `input-log.json`. **The window comes forward and takes focus** (AppKit's text input runs only in the key window): run it only when nobody is typing. No Accessibility grant: the events never leave the app |
| `AGENTLOFT_DESKTOP_ON_TOP` | `1`, with a test dir: keep the window above others without taking focus, so it renders unattended (a hidden window gets no animation frames and throttled timers) |

The window: the terminal keeps the pty's size (clipped or padded when the window differs); **Fit** makes the pty
take this window's size. Typing also takes the size. Cmd+K clears only this window's screen and scrollback: the
daemon keeps its own, and a reload or resync brings them back (a limit of the spike).

## Latency and shortcut runs (the key driver)

The driver posts real key events through macOS (Core Graphics), so WindowServer, AppKit and WebKit's input path all
run, as they do for a person typing. macOS allows that only to an app with **Accessibility**. The driver is its own
small app so that the grant covers it alone, never the terminal or the Claude tab that starts it.

Build it:

```sh
desktop/driver/build-app.sh                 # → desktop/driver/build/agentloft-key-driver.app (ad-hoc signed)
```

**Grant (once, by the person):** the first run asks macOS for Accessibility and shows the system prompt. Open System
Settings > Privacy & Security > Accessibility and turn on `agentloft-key-driver` (or add the `.app` with +). Then
run it again. A rebuild changes the ad-hoc signature: remove the old entry (select it, −) and grant again.
**Remove after the run:** the same pane, select `agentloft-key-driver`, −.

**Safety:** keys go only to the desktop app's process, and only while it is the frontmost app. If anything else
comes forward, the driver stops without typing further. It waits up to 10 s for the window to be in front: if macOS
does not let it bring the window forward, click the window.

Latency (keydown `event.timeStamp` to the first xterm.js render after the echo's write; 500 keys at
15/s into `cat`, Enter every 64 keys). Keep the Mac otherwise quiet. Leave the window in front and visible: a hidden
or unfocused window has throttled timers, and `stats.mjs` warns when the samples were taken that way.

```sh
OUT=/tmp/agentloft-latency-$(date +%s)
AGENTLOFT_ARGV='["cat"]' AGENTLOFT_DESKTOP_TEST_DIR=$OUT $APP &      # plus AGENTLOFT_URL/TOKEN/PROJECT for the daemon
open -W -a desktop/driver/build/agentloft-key-driver.app --args --out $OUT latency --count 500 --rate 15
node desktop/scripts/stats.mjs $OUT/samples.json --skip 50 --p99-ms 30   # p50/p90/p99 and where the time went
```

Every keydown gets a sample: a key with no data, no echo or no render within 1 s is written with `missed` set and no
latency. `stats.mjs` checks the samples against the driver's log (every key it sent must have one) and counts a
missed or unseen key as a failure, as infinitely slow in the percentiles; `--p99-ms` exits 1 on a failed gate.

Shortcuts (Cmd+C, Cmd+K, Cmd+=, Cmd+-, Cmd+0, then Ctrl+C, Ctrl+Z, Ctrl+D; with `--paste` also Cmd+V, after
setting the clipboard to a marker and putting the person's text back afterwards; `--paste` refuses unless the
clipboard is empty or holds plain text alone, since a richer copy, from a browser say, could not be put back whole):

```sh
OUT=/tmp/agentloft-keys-$(date +%s)
AGENTLOFT_DESKTOP_TEST_DIR=$OUT $APP &
open -W -a desktop/driver/build/agentloft-key-driver.app --args --out $OUT keys --paste
node desktop/scripts/check-keys.mjs $OUT
```

The driver writes `driver-log.json` (what it sent, or why it stopped) into `--out`. It types physical keys (US key
codes); the character comes from the current input source, and the page times whatever character arrived.

IME composition, dead keys (Option+e then e gives é; Option is not Meta), press-and-hold and dictation are checked
by hand: a driver cannot compose through an input method.

## What the numbers do not include

The page cannot see pixels: t1 is xterm.js's render call, so the compositor and the display (about one frame) are
not counted, and neither is the path from the keyboard to WebKit before the keydown event. WKWebView's
`performance.now()` steps in whole milliseconds, which is the resolution of every sample.
