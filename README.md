# agentloft

A place to work with coding agents all day: a Rust daemon owns terminals, agents and plugins; the web client and an
Electron desktop app draw them, locally or from another machine. The successor of cc-cockpit.

Status: Steps 3.1 (daemon core) and 3.2 (layout and desktop) are built. The daemon keeps projects, terminal tabs and
settings across restarts; a browser on this machine signs in with a one-time link, and a project can be shared
read-only with a guest. Tabs split and group, terminals dock in the left, right and bottom panels, programs open as
overlays over the window, and the Electron app in `desktop/` gives each project its own window. Plugins, agent
adapters, the Browser, rooms and use from another computer came in Steps 3.3 to 3.6; see `docs/handoff.md`. The design starts at `docs/design/foundations.md`;
decisions are in `docs/decisions/`; the runs' reports are `docs/spikes/step-3.1.md` and `docs/spikes/step-3.2.md`.

## Run it

Needs Rust (stable), Node 26 and pnpm 12.

```sh
pnpm install                       # once
pnpm -C client build               # the web client; the daemon embeds it at compile time
cargo run --release -p agentloft-daemon --bin agentloft-daemon
```

The daemon listens on `http://localhost:7433`, on this computer only until you say otherwise (`docs/remote.md`), and keeps its data in the platform's data folder
(`~/Library/Application Support/agentloft` on macOS). In another terminal on the same machine:

```sh
cargo run --release -p aloft -- open
```

`aloft open` prints a sign-in link and, on macOS, opens it in the default browser (`--print` only prints). It works
once, for two minutes, in one browser. From there:

- **Projects and tabs:** "Open a project" takes a folder path; the + menu opens a shell, an entry from Settings › New
  tab menu, or "Command…", which runs a command line as words, never through a shell.
- **Restart:** stop the daemon (Ctrl+C) and start it again: projects, tabs and settings are back. Shells start fresh;
  commands come back stopped, with "Run again". A browser that was signed in stays signed in.
- **Guests:** Share (or Settings › Access › Invite a guest) makes a one-time link for a guest, who watches
  the project's tabs, or only the ones you pick, and cannot type. A file you open in a terminal program (such as
  nvim) is never shown to them. Open it in another window of the same browser to try it. Remove ends the guest's
  window at once.
- **Layout:** a tab's right-click menu splits it, groups it with another tab or moves it to a panel; the buttons at
  the top right show or hide the panels. `aloft overlay -- <command>`, in a tab, opens a program over the window.
- **The desktop app:** `pnpm -C desktop start` (see `desktop/README.md`). With no daemon running, its first launch
  asks how to start agentloft: at login (a launchd agent on macOS, a systemd user unit on Linux; `aloft service
  install` does the same from a shell) or only when the app opens.

To try it without touching your real data, give it a throwaway data folder (mode 0700, short path) and a free port:

```sh
mkdir -m 700 /tmp/al-try
AGENTLOFT_DATA_DIR=/tmp/al-try cargo run -p agentloft-daemon --bin agentloft-daemon -- --port 7450
AGENTLOFT_DATA_DIR=/tmp/al-try cargo run -p aloft -- open     # in another terminal
```

Tests and the bench: see `CLAUDE.md` (Commands).

## Licence

MIT, see [LICENSE](LICENSE). The fonts in `client/theme/fonts/` have their own (SIL Open Font License), beside them. The
SDK's editor holds CodeMirror 6 and its packages (MIT): their licences are in each release, `sdk/releases/<version>/editor/`.
