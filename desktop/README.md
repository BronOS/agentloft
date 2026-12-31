# agentloft desktop

The Electron app (ADR 0022): windows onto this computer's daemon, and onto other computers' (ADR 0048). Its pages are the daemon's own web client; the app adds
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
  (the bridge's `fullScreen`). The first run, and every window on Linux, keep the system's frame. `app-log.ts` keeps the app's own `app.log` beside the daemon's: lost WebGL contexts and Chromium processes that ended, in fixed words only. `confirm.ts` and `quit.ts` are the system dialogs; `updates.ts` keeps a window's one yes for all plugins of an "Update all" (ADR 0081); `menu.ts` the macOS menu (none on Linux);
  `leaving.ts` asks a page to save what is typed in it before its window goes, for 2 s at most, and then the person,
  when the page has the only copy of a text;
  `shell.ts` opens a project's file with the system's app and shows it in Finder or the file manager, after asking the
  daemon where it is and refusing what would run (no window elsewhere has these verbs);
  `pages.ts` decides what a page of the Browser (a `<webview>`, ADR 0042) may be and do;
  `places.ts` keeps where each project's window was (`places.json`), beside the windows open at the end (`windows.json`);
  `first-run.ts` what a launch does when nothing answers; `environment.ts` what reaches a service or a daemon the app
  starts.
- `daemons.ts` and `remotes.ts` (in `src/main/`): the daemons on other computers. The first is the list
  (`daemons.json`, no secret) and the strict reading of links and of what a page reports; the second their sessions (one
  Electron partition each), connecting, the page that says a daemon does not answer, Remove, and the hidden page that
  watches a daemon with no window. Those windows get `REMOTE_VERBS` only.
- `ssh.ts` and `tunnels.ts` (in `src/main/`): a daemon over SSH (ADR 0049). The first is what `ssh` is told and what it says,
  as plain functions; the second runs it, asks through the app's page and connects again. Under test `ssh` reads
  `AGENTLOFT_SSH_CONFIG` in place of the person's own config; `e2e/ssh.spec.ts` needs OpenSSH's `sshd`.
- `installing.ts` and `packages.ts`: installing agentloft on a server through that connection (ADR 0051), and updating it
  there (ADR 0080; `update.ts` decides which server is asked about, and when). Unpackaged, the
  packages are in `target/dist` (`scripts/build-release`), or where `AGENTLOFT_PACKAGES` says.
- `src/preload/`: `preload.ts` is the bridge of a window on this computer's daemon, `remote.ts` the smaller one of a
  window elsewhere (`sdk/src/bridge.ts`), `shared.ts` what both have; `first-run.ts` the app's own page's verbs.
- `first-run/`: the app's own pages (the first start, Connect, Install, the list of daemons, `away.html`), served by the private scheme `agentloft-app:`, with the design system's stylesheet.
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
