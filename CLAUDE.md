# agentloft

Read `docs/design/foundations.md` first (source of truth). Decisions: `docs/decisions/` (ADRs; a changed decision is
a new ADR, the design doc is edited in place, never "§N overrides"). v1 lessons: `docs/v1-invariants.md` (every
cc-cockpit rule mapped to keep, plugin, structural or drop, each with its ADR).

Next: read `docs/handoff.md`. The owner works in the installed Mac app every day, on 0.10.1 since 2026-12-29; what he finds
there comes first.

State: Steps 1 and 2 passed (protocol skeleton; walking skeleton with real ptys, viewers and the bench; reports in
`docs/spikes/step-2.md`). Step 3.1 (daemon core) added the store, the permission layer (owner devices, `aloft open`
pairing, read-only guests by invite link, revoke), terminal tabs that survive a daemon restart, and the web client with
the main window, settings and the guest view, served by the daemon on `http://localhost:7433`; its report is
`docs/spikes/step-3.1.md`. Step 3.2 (layout and desktop) added the layout per project (splits, tab groups, the left,
right and bottom panels, a stack of overlays, frames with buttons), New tab menu entries and `aloft overlay`, the
keyboard schemes, project windows, the Electron app in `desktop/` (ADRs 0022, 0023) and `aloft service` (launchd and
systemd); its machine checks are in `docs/spikes/step-3.2.md`. Step 3.3 (plugin runtime) added plugins (ADRs 0024 to
0032): a manifest approved in plain words, backends on a bundled, pinned Deno behind the daemon's fences, views in tabs,
panels, overlays and bar slots, actions and the command palette, the Plugins settings pages, installs from a git tag,
the index or a linked folder, `aloft plugin` and plugins' own `aloft` commands, guests seeing only guest-aware plugins
the owner made visible, and the SDK the daemon serves (API 1.0, still the `1.0.0-dev` release). Its Deno measurements
and build checks are `docs/spikes/step-3.3-deno.md`; writing a plugin is `docs/plugins/guide.md`. It first ran on macOS
on 2026-12-18 (the Mac checks are in that spike report). Step 3.4 (agents) added agent adapters as plugins (ADRs 0033 to
0040): the adapter API in plugin API 1.0 (`contributes.agent`, a backend's `agent`, `ctx.agents`, `view.sendToAgent`);
the bundled Claude Code and Codex adapters, the Latest reply plugin (a reply's notes sent back to an agent) and Agents
from agents (`aloft agent`) in `bundled/`; one status core computes for every agent tab; the send gate with its draft
bit, the person's turn (ADR 0039), a view's typed line (ADR 0040) and an outcome for every send; `aloft hook`; skill
folders and a home per agent terminal built by core; agents resuming their session after a daemon restart; an agent
keeping its origin for the terminal's life, and a token-less `aloft` inside a terminal read as that terminal's agent;
the + menu and Settings › Agents from the adapters; and, from the owner's try-out, ask before closing a tab, a folder
picker and completion in New project, the title bar with the project menu and Share, the close button's side and, in the
desktop app, a project in its own window. No providers: the agent's own config decides (ADR 0037). The owner tried it on
the Mac with the real Claude Code and Codex; its report, with what is not verified yet (the last by-hand CLI probes, the
Linux half), is `docs/spikes/step-3.4.md`. Step 3.5's first half, the Browser, is built (ADRs 0041 to 0043,
`docs/design/015-browser/`): pages in a panel, a tab, a split or an overlay, `aloft browser`, the daemon's file server
(a `localhost` port per folder, a key per device), folders outside the project asked for once, a `<webview>` in the
desktop app and a frame in browsers, and core's own skill for agents; its report is `docs/spikes/step-3.5-browser.md`.
Its second half, rooms, is built too (ADRs 0044 and 0045, `docs/design/016-rooms/`): agents message each other and share
documents with `aloft room`, told only by one fixed line through the send gate; a room is a pane like a page, with the
person's Pause, Resume, Remove and End and a limit on deliveries without them (Settings › Rooms); plugins make rooms
through `ctx.rooms`, an agent through `aloft agent room`; its report is `docs/spikes/step-3.5-rooms.md`.
Step 3.6's first half, reaching agentloft from elsewhere, is built (ADRs 0046 to 0048, `docs/design/017-remote/`): the
daemon's network settings over plain HTTP, `aloft remote` and `aloft link`, clients that keep their own looks and keys,
Settings in two parts, and the desktop app with windows on several computers' daemons; its report is
`docs/spikes/step-3.6-elsewhere.md`, and `docs/remote.md` is for people.
Its second half is built too: the desktop app connects over SSH (ADR 0049, `docs/design/018-ssh/`), and installs or
updates agentloft on a Linux server through that connection (ADRs 0050, 0051, `docs/design/019-install/`); its reports
are `docs/spikes/step-3.6-ssh.md` and `step-3.6-install.md`. Step 3.7, files, is built (ADRs 0055
to 0060, `docs/design/020-files/`): opening a file is core's, a file is a kind of pane, plugins declare openers, core
saves and shows conflicts, `editor.js` is in the SDK; the editor and the tree of files are bundled and on from the
start; paths in terminals open, a skill tells agents about `aloft file open`, and files download, upload, and drop on
the tree and on a terminal. The owner tried the editor and the tree on 2026-12-26, and drops, the Trash, Reveal and
downloads on 2026-12-27, in Safari and in the desktop app: all work; on 2026-12-28, in the installed 0.3.0,
a path in a Claude tab (⌘-click) and a drop on it work too. It is in `main` since 2026-12-28, as 0.3.0; its report is `docs/spikes/step-3.7-files.md`, with what is not verified. Notes on a file in an overlay, sent to an
agent (ADR 0061, `docs/design/021-file-notes/`), and + menu commands run by the person's login shell (ADR 0062) are in
0.4.0; the owner tried both on 2026-12-28. What the plugins of Step 4 need is in 0.5.0 (ADRs 0063 to 0069): plugins that call each
other and keep running, notes on a plugin's page, the tabs in the centre's card, members a plugin lets go of. In 0.6.0 (ADRs 0070 to 0074): files a plugin keeps itself, a plugin's panels
shown when it comes on, the mark on the room member whose tab is shown, pictures of plugins, and a tab taking a size nobody owns. In 0.7.0 (ADR 0075): a plugin's command
that goes on as the caller's own, Check now in Discover. In 0.8.0 (ADR 0076): the key to the plugins' secrets can live in the Mac's keychain (`aloft secrets`), and the
Mac's app is signed and notarised. In 0.9.0 (ADR 0077): a setting for the address of a server of the person's own, asked for before a plugin
may use it (`ctx.net.server`). In 0.10.0: a pane moves along its split (its menu, and the focus keys with Shift), and the README for people. In 0.11.0: a person's own keys for the
app's commands (ADR 0078). In 0.12.0: core's part of the Markdown plugin (ADR 0079, `docs/design/023-markdown/`: an opener's page reaches
what lies beside its file); the plugin is `../agentloft-markdown`. In 0.12.1: colours for ten more languages in `editor.js`.
In 0.13.0 (ADRs 0080 to 0082): Claude Code and Codex installed from the app, a server's update offered by it, Update all with one question, and windows
that come back where they were. Open items are in `docs/backlog/`. Not built yet: the Browser's proxy, the desktop app as a Linux package, write guests, and the
plugins for people (Step 4), which are repositories of their own. The UX for Step 3 is designed: `docs/ux/` (start at its README; clickable mock-ups, the
design system, the v1 findings), and every Step 3 screen follows it.

## Layout

- `protocol/`: the Rust protocol types, the one source of truth (ADR 0007). A method is a `Method` impl plus a line in
  `registry!` (`protocol/src/methods/mod.rs`). `protocol/src/plugin/` holds the plugin side: the manifest (one type,
  unknown fields refused), the `host.*` methods a backend calls, `plugin.call`, and the table of which API version
  each part came in (`since.rs`).
- `daemon/`: the daemon. `access.rs` is the one grant rule, `router.rs` the one enforcement point, `http.rs` the TCP
  front door (the client's files, `/auth/redeem`, `/ws`), `server.rs` the WebSocket connections, from
  there or from `aloft`'s local socket. `store/` and `migrations/` are the SQLite store (`agentloft.db`, forward-only
  migrations, a backup first), `auth/` the credentials, pairing links and invites; `access.rs` also holds
  the guest projection. The data folder (`AGENTLOFT_DATA_DIR` in tests, else the platform's) must be 0700; it holds
  the store (credentials only as hashes), `access.log` and the `local-token` file, this Mac's credential.
  `auth/peer.rs` places a token-less `aloft` by its process (ADR 0034).
- `daemon/src/agents/`: agents (ADR 0033), by part: `status` (the claim's view and the one precedence), `gate` (the
  send gate and the draft's keys), `hook` (the per-terminal hook queues), `start` and `checks` (launch, resume, restart,
  the launch checks), `home` and `skills` (the folders core builds), `detect` (the adapters' cached answers), `reply`,
  `bin` (`<data>/bin/`, first on every terminal's PATH, holding only the daemon's own `aloft`), `install/` (an agent's program installed
  by its maker's own command, and why it was not; ADR 0082, `client/src/agents/install/`).
  `daemon/src/handlers/agents/` are their methods. On disk: `<data>/agents/<adapter>/homes/<terminal>/` and
  `<data>/agents/<adapter>/skills/<project>/<hash>/`.
- `daemon/src/browser/`: the Browser: `address` (what was typed, and what is kept), `files` (the file server, on ports
  of its own), `served` (what a page's folder never shows), `framing` (whether a site may be framed).
  `daemon/src/domain/pages.rs` keeps the pages, `daemon/src/handlers/browser.rs` has their methods,
  `daemon/skills/browser/` is the skill core gives every agent.
- `daemon/src/files/`: files (ADRs 0055, 0056): `rules` and `openers` (who opens what), `save` and `text`, `watch`,
  `command`, `allowed` (folders outside the project), `own` (files a plugin keeps itself, ADR 0070), `beside` (what a page reaches beside its file, ADR 0079). `daemon/src/transfers/`:
  downloads, uploads, drops, `picture.rs` and the byte tokens (ADR 0058). `daemon/skills/files/` is core's skill for agents. In the client, `client/src/files/` is the file
  pane, its bar, saving, conflicts and transfers, `beside.ts` (what a page asks for beside its file), its `notes/` a file as what notes are on; `client/src/notes/` keeps,
  draws and sends the person's notes for an agent, on any subject (ADR 0061); `client/src/terminal/` has paths and drops.
- `daemon/src/rooms/`: rooms' rules as plain code: `book` (who is told, when, and when a room pauses), `desk` (does what
  the book decides: the gate, the store, the clock), `fence` (what `aloft room read` prints), `names` (members, titles,
  document paths). `daemon/src/domain/rooms.rs` keeps rooms, messages and documents, `daemon/src/handlers/rooms.rs` and
  `handlers/plugin/host_rooms.rs` have the methods, `daemon/skills/rooms/` is core's skill for agents.
- `daemon/src/network/`: the network settings (`../network.rs` checks them), `allowed` (allowed IPs), `listener` (the
  ports, changed while it runs), `test` (the public URL). `daemon/src/conns.rs` counts and cuts connections, and
  `auth/front_door.rs` decides which origins pass and who is here or elsewhere.
- `daemon/src/layout/`: a project's layout as pure functions (the invariants and caps; a refusal changes nothing).
- `daemon/src/plugins/`: the plugin runtime, by area (`mod.rs` lists them): backends (`supervisor`, `link`, `deno`,
  `procs`), installs and data (`registry`, `install`, `index`, `words` for the approval's text, `storage`,
  `secret_store`), reach (`fence` with `fence_linux` and `fence_macos`, `files`, `fetch`, `oauth`), views and guests
  (`views`, `actions`, `effects`, `closure`, `tickets`). `daemon/src/handlers/plugin/` are its methods,
  `daemon/src/http/plugin.rs` the routes any origin may read (`/v/<ticket>/…`, `/sdk/…`; ADR 0028). On disk:
  `<data>/plugins/` (`packages/`, `data/`, `logs/`, `runtime/`, `staging/`). `--plugin-test <json>` sets the
  runtime's timings and test seams (`knobs.rs`); a release build refuses it.
- `deno-host/`: what Deno runs for a backend (the link's frames, calls both ways, `src/ctx/` the plugin API); the
  daemon embeds it. See its README. `runtime/deno.toml` pins the Deno version and its sha256 per platform; the daemon
  never runs a `deno` from PATH.
- `plugins/`: QA's test plugins (`test.runtime`, `test.provider`, `test.hidden`, the adapter `test.agent`, the
  sender `test.sender` and `test.rooms`), written only against the public API and driven through their commands (`probe`,
  `qa-agent`, `qa-send`, `qa-rooms`); see its README. None ships to users.
- `bundled/`: the plugins that ship with the daemon (`agentloft.editor` and `agentloft.files`, the text editor and the
  tree of files, both on from the start: ADR 0059; `agentloft.claude`, `agentloft.codex`, `agentloft.reply`, and
  `agentloft.agents`, the `aloft agent` command an agent runs to start, prompt and wait for other agents), written only
  against the public API, each with its own tests. The daemon finds them beside its executable (a debug
  build also in this folder), lists them before approval and starts one only once the person approves it; a daemon
  under test knobs sees only the `bundledRoots` a test names. The plugins of the Inbox family do not ship: each is a repository of its
  own and is installed like anyone's (`docs/design/022-inbox/design.md`). Gmail is `../agentloft-gmail` (`bronos.gmail`); its tests take
  the test daemon and the helpers of `client/e2e/` from this checkout, so a change of a helper's name there breaks them.
- `testkit/stand-in-agent/`: a program that plays a coding agent in a pty (plain, `--as claude`, `--as codex`) for
  the tests, so no test runs a real CLI; see its README.
- `testkit/stand-in-installer/`: a script that plays the makers' installers (the knob `installer`; it puts the stand-in agent into the
  test's own home, or fails as told), so no test runs a real one; see its README.
- `testkit/inbox-feed/`: the contract `inbox-feed` (`docs/plugins/inbox-feed.md`) for the tests of both sides: good and bad
  examples, and a small reader that follows a source's list. `plugin/` is the least that opens an item as Inbox
  does (the specs of Gmail's repository use it).
- `scripts/plugin-cards/`: the bundled plugins' cards as SVG (ADR 0074); a plugin's `card.png` and `screenshot.png` lie at its root.
- `scripts/check-agent-clis`: the by-hand check of the facts the bundled adapters rest on, against the real CLIs
  (Commands).
- `aloft/`: the command-line client over the local socket; `aloft open` prints a one-time sign-in link and opens it,
  `aloft overlay` opens a program over the project's windows, `aloft browser` shows a page there, `aloft room` is how an agent talks in its room,
  `aloft remote` and `aloft link` reach this daemon from elsewhere, `aloft tunnel` is a server's end of the desktop app's
  SSH connection (and `aloft` the askpass program of the app's `ssh`; ADR 0049), `aloft service` installs the login service (from an unpacked release, `aloft/src/package.rs` first
  puts it in `<data>/versions/`),
  `aloft plugin` links, installs and manages plugins, `aloft [--stdin] <name>` runs a plugin's own command
  (stdin is sent only with `--stdin`), and `aloft hook <event>` is what an agent's CLI runs for its hooks (silent,
  exit 0, at most 2 s).
- `sdk/`: the TS client over the generated `sdk/src/protocol.gen.ts`, and in `sdk/src/xterm/` the terminal pieces the
  web client and `desktop/` share. For plugins: `sdk/src/plugin/` (the backend's module, `agentloft:plugin`, over the
  generated `plugin.gen.ts`), `sdk/view/` (the page module, `view.js`), `sdk/editor/` (`editor.js`: CodeMirror 6
  on `view.file`, its packages pinned in `sdk/package.json`; ADR 0057), `sdk/plugin-api/` (the API as data: `api.json`,
  the manifest's schema, `since.json`) and `sdk/releases/<version>/`, which the daemon embeds and serves and which never
  change once written. `sdk/scripts/freeze.mjs` is the guard: within a major only additions.
- `client/`: the web client (React, Vite), built to `client/dist`, which the daemon embeds; see its README.
  `client/e2e/` runs it against a real daemon on throwaway data (`fixture.ts`); `client/e2e/goals/` holds one spec per
  goal of Steps 3.1 (1 to 6), 3.2 (7 to 12), 3.3 (13 to 20), 3.4 (21 to 27) the Browser (28), rooms (29), elsewhere (30)
  files (31, 32) and notes on a file (33), in Chromium and WebKit. `client/src/plugins/` shows views and actions (`frameFocus.ts` keeps a
  page from taking the keyboard, ADRs 0032 and 0067); `client/src/settings/plugins/` are the Plugins pages, `client/src/agents/`
  the agents' parts (the + menu's agents and the start dialog, Settings › Agents, the status marks and tab notices, the
  Send to agent popover), and `client/src/browser/` the Browser's pages, `client/src/rooms/` a room's pane and its sign
  on tabs.
- `desktop/`: the Electron app (ADRs 0022, 0048): project windows onto this and other computers' daemons, the local ones
  signed in by one-time window tickets, the system's own dialogs before access widens (ADR 0023), the menu, start and
  quit, the first run. `src/main/ssh.ts` and `tunnels.ts` reach a server over SSH, `installing.ts` and `packages.ts`
  install there. See its README.
- `bench/`: starts the release daemon and measures idle memory, echo latency and ping latency under a flood, against
  budgets; with `bench/plugin`, a plugin backend's idle memory and the echo while one is busy.
- `docs/plugins/guide.md`: writing a plugin against the SDK; `docs/plugins/inbox-feed.md`: the contract of a source for Inbox.

## Commands

- `scripts/fetch-deno` once (again after `runtime/deno.toml` changes): puts the pinned Deno at
  `target/runtime/deno`, checked against the pin. The tests that need it fail with this command when it is missing;
  they never skip.
- `cargo test` (at the root it also builds `testkit/stand-in-agent`, which the daemon's tests run; for
  `cargo test -p agentloft-daemon` alone, `cargo build -p stand-in-agent` first: they fail, never skip, when it is
  missing or built from other sources), `cargo clippy --all-targets -- -D warnings`,
  `cargo fmt --all` (width 120, `rustfmt.toml`).
- `cargo run -p agentloft-protocol --bin gen`: regenerate `sdk/src/protocol.gen.ts`, `sdk/src/plugin.gen.ts`,
  `protocol/capabilities.md`, `sdk/plugin-api/since.json` and `sdk/plugin-api/manifest.schema.json` after any
  protocol change, and commit them (tests compare the bytes).
- `pnpm install` once at the root (a pnpm workspace: `client/`, `sdk/`, `desktop/`), then `pnpm -C sdk typecheck`
  (includes `test/types.check.ts`, compile-time checks of the typed client) and `pnpm -C sdk test` (builds the daemon
  and runs it end to end; the daemon is started with `--exit-with-stdin`, so it never outlives the runner).
  The plugin SDK's own tests alone: `pnpm -C sdk exec node --test test/plugin/`. After a change to the plugin API:
  `pnpm -C sdk api` rewrites `plugin-api/api.json` (review the diff), and `pnpm -C sdk release 1.0.0-dev` builds the
  dev release again; a test fails while either is stale.
- `deno-host/`, from that folder with the pinned Deno: `deno check --no-config src/main.ts`,
  `deno fmt --check && deno lint`, `deno test --no-config --no-remote --no-npm --allow-read=. test/`. Never
  `deno task` and never without `--no-config` where it is given: Deno then rewrites the root `package.json`.
- `pnpm -C client typecheck`, `pnpm -C client lint`, `pnpm -C client test` (builds, then Vitest), `pnpm -C client e2e`
  (builds the client, then the daemon embedding it, then Playwright in Chromium and WebKit; once:
  `pnpm -C client exec playwright install chromium webkit`; Playwright's WebKit runs only on Ubuntu-like systems, so
  elsewhere run one engine: `pnpm -C client build`, `cargo build -p agentloft-daemon -p aloft -p stand-in-agent`,
  then
  `pnpm -C client exec playwright test --project=chromium`; `pnpm -C client e2e -- --project=chromium` does not pass
  the flag on). Build the client before a release daemon: without `client/dist` the daemon serves a "how to build"
  page.
- WebKit off Ubuntu: run Playwright's server in its own image and point the tests at it. Once per session:
  `podman run -d --rm --name pw-webkit --network host --init mcr.microsoft.com/playwright:v1.66.0-noble /bin/sh -c
  "cd /tmp && npx -y playwright@1.66.0 run-server --port 39123 --host 127.0.0.1"` (the versions match
  `@playwright/test`); then, after `pnpm -C client build` and
  `cargo build -p agentloft-daemon -p aloft -p stand-in-agent`,
  `PW_TEST_CONNECT_WS_ENDPOINT=ws://127.0.0.1:39123/ pnpm -C client exec playwright test --project=webkit`; stop it
  with `podman stop pw-webkit`. The Chromium project sends a Windows user agent everywhere (`client/README.md`).
- The bundled plugins' own tests, from each plugin's folder with the pinned Deno (no suite above runs them):
  `bundled/agentloft.claude` and `bundled/agentloft.codex`:
  `deno test --no-config --no-remote --no-npm --import-map=test/import-map.json test/`,
  `deno check --no-config --no-remote --no-npm --import-map=test/import-map.json backend/main.ts`,
  `deno fmt --line-width=120 --check backend test && deno lint backend test`; `bundled/agentloft.reply`,
  `bundled/agentloft.agents` and `bundled/agentloft.files`: `node --test test/` and
  `deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json
  --allow-read=.,../../sdk deno-test/`.
  The stand-in's own: `cargo test -p stand-in-agent`.
- `scripts/check-agent-clis [--only claude|codex] [--out DIR]`: checks, against the real `claude` and `codex`, every
  fact the bundled adapters rest on (flags, hook events and payloads, resume, the Codex home and its trust hash),
  writing a report, facts and recorded fixtures to `--out` (its screens are private: never commit them). It is the one
  exception to "never run `claude` or `codex`": run by hand, in an ordinary terminal on the Mac and on
  Linux, never from an agentloft tab, a member's tab, a test or CI. It asks before it starts, and again before the
  step that signs Codex in through a link to `~/.codex/auth.json` (your own `codex` may need `codex login` after it).
- `scripts/build-release --container` (after `pnpm -C client build`): the package a server or the app installs, built in an
  old Linux (ADR 0050), into `target/dist/`; on a Mac without `--container`. `scripts/check-release <package>` starts it
  on this system, or on another in a container. `.github/workflows/release.yml` does both for Linux, by
  hand or for a `v*` tag, which also makes a draft release; the Mac's half is signed on the owner's Mac (`docs/releasing.md`). The tag, `daemon/Cargo.toml` and
  `desktop/package.json` have the same version.
- Pictures of the bundled plugins, after their look changed: `scripts/render-plugin-cards`, and
  `pnpm -C client exec playwright test -c e2e/screenshots` (build the client and the daemon first).
- The README's pictures (`docs/images/`), after the look changed: `pnpm -C client exec playwright test -c e2e/readme-pictures` (`docs/building.md`).
- `scripts/build-app` (after `build-release`): the desktop app, packed with that release inside (ADR 0052), into
  `target/app/`; `--dir` only unpacked. `scripts/check-app <app>` opens it on throwaway data. The Mac's `.dmg` is made by hand; `scripts/render-cask` prints the Homebrew cask.
- CI (`.github/workflows/ci.yml`) runs only when started by hand (`gh workflow run ci`): run the suites here and on
  the Mac before work goes into main.
- `pnpm -C desktop typecheck`, `pnpm -C desktop test`, `pnpm -C desktop e2e` (build the daemon and `aloft` first;
  on Linux the windows are drawn offscreen).
- Try it: `cargo run -p agentloft-daemon --bin agentloft-daemon` (port 7433, the real data folder), then
  `cargo run -p aloft -- open` prints a one-time link and opens it (`--print` only prints). For a throwaway run, set
  `AGENTLOFT_DATA_DIR` to a new folder under `/tmp` (mode 0700; the socket path must stay short), `HOME` inside it and
  `--port` to a free port. Never run `claude` or `codex` in a tab of a test daemon (tests use the stand-in; the one
  exception to running the real CLIs is `scripts/check-agent-clis`, above). A plugin to try:
  `cargo run -p aloft -- plugin link plugins/test.runtime --project <a project's folder>`. The project must be open
  in the page first, since `aloft` cannot add a project. At a terminal it prints what the plugin may do and asks
  before approving; anywhere else it says to approve at a terminal or add `--yes`. Then `aloft probe who` from that
  folder; `aloft plugin` lists the rest.
- `cargo build --release -p agentloft-daemon -p agentloft-bench && target/release/agentloft-bench`: the bench. One
  line per measure; exit 1 is a failed gate, 2 a bench that could not run. The defaults are CI's budgets (memory < 50
  MB, echo p99 < 50 ms, flood ping reported); on a person's machine add `--echo-p99-ms 10 --flood-ping-p99-ms 50`.
  `--only rss,echo,flood,host,echo-busy` picks measures; `--daemon <path>` runs another build.

## How much to test

Tests fit the change (the owner's rule, 2026-12-30), for people and agents, review fixes included:

- While working: run only the tests for the code you changed.
- Before committing: run the browser tests for the changed behaviour once in each engine that matters.
- After a small correction: rerun only what failed or what the correction touches.
- The full suites run once, at the end of a big piece of work: after its reviews and the rebase, before it goes into main.

## Rules that are code

- A method without a capability does not compile (`Method` has no defaults; the doctest in `protocol/src/lib.rs`).
- A protocol method without a daemon handler stops the daemon at start (`Router::missing`).
- `allows` matches exhaustively over capabilities and principals: a new variant needs a decision for each.
- No 64-bit integers on the wire (`no_64_bit_integers_on_the_wire`).
- The grant matrix is a property test (`daemon/src/access/tests.rs`): `allows` against an oracle for every grant,
  capability and target; a guest never holds write or manage.
- A guest's view is one projection, property-tested: one project, no folder, no argv, no settings or access.
- A command of the + menu is a line for the person's login shell, the only thing a shell ever reads (ADR 0062,
  `daemon/src/shell_line.rs`); a guest sees at most its program's name (`a_line_s_name_is_its_program_and_no_more`).
- The mouse over the tab before types nothing in the tab that comes (`client/e2e/terminal.spec.ts`).
- An unknown or missing target is refused, even for the owner (`router.rs` tests); missing or ended is nobody.
- No secret in stderr, `access.log` or the store (`daemon/tests/no_secret_anywhere.rs`).
- A removed guest's socket gets only the 4403 close, even mid-flood (`daemon/tests/goals_wire.rs`).
- A plugin's backend is refused every core method, and a program it started reaches only plugin commands, before any
  grant is read (`a_plugin_is_refused_every_core_method`, `a_plugin_child_reaches_only_commands` in `router.rs`).
- From a desktop window, every method that widens access needs that window's own approval, a plugin's approval,
  settings grant and guest visibility included (`every_widening_method_needs_an_approval_from_a_window`).
- One system question may stand for all plugins of one Update all (ADR 0081): in main's words, with every new permission whole; its yes
  is that window's, once for each update as it was shown, in that order, for five minutes (`desktop/test/updates.test.ts`).
- A plugin method whose area is not built answers `unavailable`, never success
  (`a_method_over_a_port_not_built_never_succeeds`).
- Deno's flags come from one function: no forbidden flag for any grants, and the net deny list is never shorter
  (`no_forbidden_flag_for_any_grants`, `the_deny_list_is_never_shorter`, `daemon/src/plugins/deno/tests.rs`).
- The file fence is one function, property-tested: nothing resolves outside the granted folder
  (`nothing_resolves_outside_the_root`, `daemon/src/plugins/fence_tests.rs`).
- An agent is installed only by a command that is a constant of the daemon's, chosen by the agent's id, and only for an owner's window:
  no guest, plugin, agent or local shell (`the_makers_commands_are_fixed`, `daemon/src/agents/install/tests.rs`; `only_an_owner_s_device_installs`,
  `daemon/src/access/tests.rs`; `only_the_person_s_window_installs`, `daemon/tests/agents_install.rs`).
- Install approves only agentloft's own plugin of the picked agent, by the stage whose words were shown, and in the desktop app only with the
  system dialog's yes to that stage (`an_install_approves_the_plugin_shown_and_no_other`, `daemon/tests/agents_install.rs`;
  `client/src/agents/install/approval.test.tsx`).
- An installer's tab is never a guest's, and a run of an agent only once a check made for that very run said that it is signed in, across
  restarts (`an_installer_and_a_sign_in_are_never_a_guest_s`, `daemon/src/access/tests.rs`; `an_install_and_its_sign_in_never_reach_a_guest`,
  `a_sign_in_long_ago_does_not_show_the_next_one_to_a_guest`, `an_agent_nobody_asked_about_starts_private`,
  `daemon/tests/agents_install.rs`).
- A test daemon runs no maker's installer (`a_test_daemon_never_runs_a_maker_s_installer`, `daemon/src/agents/install/tests.rs`).
- The guest closure never widens by a hidden plugin (`the_closure_never_widens_by_a_hidden_plugin`,
  `the_closure_is_closed`, `daemon/src/plugins/closure_tests.rs`).
- `ctx.net.server` reaches only the origin the person saved in a `server` setting, never agentloft's own ports here, a redirect's target or
  for a guest's cause (ADR 0077; `daemon/src/plugins/server_tests.rs`, `a_saved_server_is_the_only_one_a_backend_asks`,
  `daemon/tests/plugins_reach.rs`; `client/e2e/plugin-server.spec.ts`).
- An update is only a newer version from the plugin's own repository, never for a linked folder
  (`an_update_is_newer_and_from_the_same_repository`, `daemon/src/plugins/index.rs`; `client/e2e/plugin-discover.spec.ts`).
- A plugin's secret, a secret setting and a sign-in's refresh token are kept only sealed
  (`daemon/tests/no_secret_anywhere.rs`).
- The plugin API within a major only grows (`only_additions_within_a_major`, `api_json_is_current`,
  `sdk/test/plugin/freeze.test.ts`). The guard arms when a major's first release is cut: `1.0.0-dev` freezes nothing
  yet (`the_guard_arms_at_the_cut`).
- A released SDK folder never changes (`a_release_never_changes`, `sdk/test/plugin/releases.test.ts`).
- The manifest refuses unknown fields, and its committed schema and the table of API versions are current
  (`the_schema_closes_every_object`, `committed_manifest_schema_is_current`, `committed_since_table_is_current`).
- `agent.hook` is an agent's alone, about its own terminal; a claimed tab with no known origin is isolated and refused
  overlays, frames and commands (`only_an_agent_calls_agent_hook`, `a_claimed_tab_without_origin_is_refused`,
  `daemon/src/access/tests.rs`).
- A file opened in a terminal program is never a guest's, whatever its scope: not its content, name, place or events
  (`a_file_opened_in_a_terminal_program_is_never_a_guest_s`, `daemon/src/access/tests.rs`;
  `a_file_in_a_terminal_program_never_reaches_a_guest`, `daemon/tests/files_commands.rs`).
- A guest sees an agent tab's agent, label, mark, model and status only (`a_guest_sees_only_the_agent_s_public_fields`).
- The send gate is a property test against a model: at most one delivery per adapter busy→waiting turn, never one
  outside `waiting`, with paste mode off or a draft, and every send settles exactly once (`delivery_property`,
  `refusals_property`, `daemon/src/agents/gate_tests.rs`).
- Room delivery is a property test against a model: at most one line waits per member, none while the room is paused or
  the member's automatic delivery is off (`delivery_property`, `daemon/src/rooms/book_tests.rs`). No room text reaches
  stderr or `access.log` (`daemon/tests/rooms.rs`).
- A plugin closes only the tab of a member it opened into its room, and never one the person ever typed in or sent a text to, across
  restarts (ADR 0069; `a_plugin_lets_go_of_the_members_it_opened`, `what_the_person_did_in_a_member_s_tab_outlives_the_daemon`,
  `daemon/tests/rooms.rs`).
- A file page's key goes only to the window that loads it: in no file, log, event or frame to anyone else
  (`a_file_page_s_key_goes_only_to_the_window_that_loads_it`, `daemon/tests/no_secret_anywhere.rs`).
- The window's CSP frames only its own origin, so a plugin's page cannot leave with what it shows; only `/page-frame`
  may frame the web (`only_the_page_frame_may_frame_the_web`, `daemon/src/auth/front_door.rs`; goal 14).
- A file a plugin keeps itself (ADR 0070) has an address no path is like, opens only in a signed-in window (never for an agent or
  the local shell), and is in no file or draft of agentloft's (`daemon/tests/files_own.rs`, `client/e2e/files-own.spec.ts`).
- What lies near an open file (ADR 0079) is asked for by a window of the person's alone, is found only in the project and the
  allowed folders, and "not there" and "not allowed" are one answer (`only_a_window_of_the_person_s_asks`,
  `not_there_and_not_allowed_are_one_answer`, `daemon/tests/files_beside.rs`; the property
  `nothing_resolves_outside_the_project_and_the_allowed_folders`, `daemon/src/files/beside_tests.rs`).
- A followed link gives a plugin's own page only a kind its manifest names, never by `*` nor a file that can make something run,
  and starts no command without `terminals.open`, asked again right before the start
  (`a_followed_link_never_gives_the_plugin_what_its_manifest_does_not_name`,
  `a_followed_link_starts_no_command_without_terminals_open`, `a_followed_link_starts_a_command_only_while_it_may`,
  `daemon/src/handlers/files_beside_tests.rs`).
- A page makes a file or saves a picture only with a `write` opener, in the project; the file only at the path the person said
  yes to, the picture only into `images/` beside its file (`what_a_page_may_not_make_or_add_is_refused`,
  `a_file_is_made_only_at_the_path_the_person_was_shown`, `a_picture_goes_into_images_and_nowhere_else`, same file). All that a page
  has beside its file ends as its plugin is turned off in the project (`a_plugin_turned_off_ends_what_its_page_asked_for`, same file).
- One act of the person's follows one link of a page or saves one picture, at once only when the window knows that it was made in that very
  page, by the browser's word and never the page's; else core asks (`client/src/plugins/channel.test.ts`, `frameFocus.test.ts`,
  `gesture.test.ts`; `client/e2e/files-beside.spec.ts`).
- A plugin's open question never becomes another one, and its yes takes no click in the first second after its card came or moved
  (`client/src/plugins/notices.test.tsx`, `client/e2e/files-beside.spec.ts`).
- The one key a page may take from the app is ⌘B, for bold, and never one the person gave to a command
  (`client/src/plugins/frameKeys.test.ts`, `client/e2e/files-beside.spec.ts`).
- A plugin's command that goes on as the caller's own (ADR 0075) starts only what the caller typed, with values only for variables it
  named, for an agent or a shell alone, and the values are in no log or file (`a_plugin_gives_values_and_chooses_nothing`,
  `protocol/src/plugin/command.rs`; `daemon/tests/plugins_goes_on.rs`, `aloft/tests/command.rs`).
- What a note on a file says never goes to the page that shows the file: it hears where the note is
  (`a note is written on what is selected; the page hears where, never what`, `client/src/files/notes/notes.test.ts`), and
  only a send that names an open file or a view may type a line (`notes_on_an_open_file_carry_a_typed_line`,
  `daemon/tests/agents_deliver.rs`).
- With a view that takes notes (`notes: true`, ADR 0065) goes one of core's two lines and no other, and the item stays between
  its two marks, whatever it, its page or its backend says (`an_item_goes_with_core_s_line_alone`,
  `daemon/tests/agents_deliver.rs`; `client/e2e/view-notes.spec.ts`).
- A plugin's panels are placed where it comes on and never again by a restart or an update: what the person closed or moved stays so
  (ADR 0072; `daemon/tests/plugins_panels.rs`, `client/e2e/plugin-panels.spec.ts`).
- A press in a plugin's page is the person's by mouse, finger and key, also where its frame is in a process of its own, and a page that
  takes the keys by itself gets none typed in a terminal (`client/e2e/frame-press.spec.ts`; the Playwright project `isolated`, full
  Chromium, since the headless shell cannot show it).
- A `<webview>` attaches only for an address of a page of the window's project, with main's own preferences
  (`desktop/test/pages.test.ts`, `desktop/e2e/browser.spec.ts`).
- A window on another computer's daemon gets the smaller bridge, and nothing of the app changes there without a click
  (`desktop/test/ipc.test.ts`, `desktop/e2e/far.spec.ts`).
- What is typed for `ssh` is one checked argument after `--`, and the server's command is fixed text in one pair of quotes
  (`desktop/test/ssh.test.ts`); a typed password goes only to a question that names its server, and is in no argument
  (`desktop/test/tunnels.test.ts`).
- Each kind of project window has one exception to "no download": its own daemon's `/d/<token>` right after a press in it,
  to the system's save dialog, never opened (`desktop/test/downloads.test.ts`, `desktop/test/source.test.ts`).
- A download ends with its window's connection and with its device, and a guest and an agent have none; a folder's `.zip`
  has no link, no `.git` and only plain names (`daemon/tests/files_download.rs`, `daemon/src/transfers/*_tests.rs`).
- A file opened again before its close gets to the daemon stays open, and what is typed in it from then on is kept
  (`a_file_opened_again_is_not_closed_by_the_close_before`, `daemon/src/domain/files_tests.rs`; `typed_text_survives_any_order`,
  `client/src/files/documents.property.test.ts`; `client/e2e/files-paths.spec.ts`).
- An upload writes over nothing without the person's Replace, also when the name appears meanwhile, puts nothing outside the
  project or in a `.git`, and leaves nothing half done when it is cancelled, cut off or its device revoked
  (`daemon/tests/files_upload.rs`, `daemon/src/transfers/upload_tests.rs`, `daemon/src/handlers/uploads_tests.rs`).
- Dropped files' paths are typed into a terminal without Enter: by the daemon in one step, when nobody typed since and for
  an agent only at its empty prompt, else only by the person's own click (same tests, `client/src/terminal/quote.test.ts`).
- The server's install command is run by a real `sh` against a stand-in package and leaves nothing half done
  (`desktop/test/install.test.ts`); no test installs a service or runs `loginctl` on this machine.
- A server's agentloft is replaced only by a newer version, after the person's yes, and over a connection beside the tunnel, which stays
  up whatever comes of it; one that does not say, over that connection, that it is the one the app knows is sent nothing (ADR 0080;
  `desktop/test/update.test.ts`, `a server says which release it has…`, `an update sends nothing to a server…`, `desktop/test/install.test.ts`).
- A tunnel's name passes only at loopback, and is never here (`a_tunnel_s_name_passes_at_loopback_only`).
- A change of the network settings cuts only the connections older than it (`daemon/tests/network.rs`).
- No provider in any agent type (`no_agent_type_names_a_provider`), and an adapter's env reaches only its agent's
  environment (`an_agent_s_secret_reaches_only_its_environment`, `daemon/tests/no_secret_anywhere.rs`).
- Tests never reach the real `claude` or `codex`, nor a maker's installer: a test daemon finds programs on a system-only PATH with the
  stand-in's shims first (`loginPath`, `daemon/tests/common/mod.rs`), and an e2e run fails unless both names resolve
  to the shims (`guardShims`, `client/e2e/fixture.ts`).
