# agentloft desktop

The Electron app (ADR 0022): a window onto the local daemon. Its pages are the daemon's own web client; the app adds
what a browser cannot do: windows per project, the system's own confirmation before access widens, the menu, start and
quit, and the first run.

## How it is built

- `src/main/`: the main process. `daemon.ts` finds the daemon (`agentloft-daemon --paths`), checks that its `run`
  folder is a real folder, ours and 0700, and keeps the app's one connection on the local socket, with no credential.
  Window tickets (`access.windowTicket`), approvals (`access.approve`), `daemon.stop` and the state go over it.
  `ipc.ts` answers the bridge only for the top frame of one of the app's windows at exactly the daemon's origin, with
  exact argument shapes. `windows.ts` is the only place a window is made (sandboxed, isolated, no Node) and keeps it
  on its origin. On macOS a project window hides the system's title bar and keeps its window buttons, inset in the
  page's title row (`frameOf`): that row drags the window, and the page leaves the buttons room except in full screen
  (the bridge's `fullScreen`). The first run, and every window on Linux, keep the system's frame. `confirm.ts` and `quit.ts` are the system dialogs; `menu.ts` the macOS menu (none on Linux);
  `pages.ts` decides what a page of the Browser (a `<webview>`, ADR 0042) may be and do;
  `first-run.ts` what a launch does when nothing answers; `environment.ts` what reaches a service or a daemon the app
  starts.
- `src/preload/`: `preload.ts` is the project windows' bridge (`sdk/src/bridge.ts`); `first-run.ts` the first-run
  page's two verbs.
- `first-run/`: that page, served by the private scheme `agentloft-app:`, with the design system's stylesheet.
- `build.mjs`: esbuild to `dist/` (main and preloads as CommonJS, the page and its theme and fonts).

The app never names, reads or passes the `local-token` file. A page signs in with a one-time window ticket per
connection, which it never stores.

## Commands

`pnpm install` at the root, then in `desktop/`. If `node_modules/electron/dist` is missing afterwards (on the first Mac run
neither `pnpm install` nor `pnpm rebuild electron` fetched it), run `node node_modules/electron/install.js` there
once.


- `pnpm build`, `pnpm start` (builds, then runs the app; unpackaged, it uses `target/debug/agentloft-daemon` and
  `target/debug/aloft`, or the files `AGENTLOFT_DAEMON` and `AGENTLOFT_ALOFT` name).
- `pnpm typecheck`, `pnpm test` (unit, `node --test`).
- `pnpm e2e`: builds, then runs the app under Playwright's Electron driver against a real daemon on throwaway data
  (build the daemon and `aloft` first: `cargo build -p agentloft-daemon -p aloft`). On Linux the windows are drawn
  offscreen; `AGENTLOFT_E2E_SHOW=1` shows them. CI does not run the desktop tests: run them locally before merging.
- `--port N` passes a port to a daemon the app starts; `AGENTLOFT_X11=1` runs it under XWayland.
