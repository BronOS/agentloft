# agentloft

Read `docs/design/foundations.md` first (source of truth). Decisions: `docs/decisions/` (ADRs; a changed decision is
a new ADR, the design doc is edited in place, never "§N overrides"). v1 lessons: `docs/v1-invariants.md` (every
cc-cockpit rule mapped to keep, plugin, structural or drop, each with its ADR).

Next: Step 3.3 (plugin runtime), starting with Shape: read `docs/handoff.md`.

State: Steps 1 and 2 passed (protocol skeleton; walking skeleton with real ptys, viewers and the bench; reports in
`docs/spikes/step-2.md`). Step 3.1 (daemon core) added the store, the permission layer (owner devices, `aloft open`
pairing, read-only guests by invite link, revoke), terminal tabs that survive a daemon restart, and the web client
with the main window, settings and the guest view, served by the daemon on `http://localhost:7433`; its report is
`docs/spikes/step-3.1.md`. Step 3.2 (layout and desktop) added the layout per project (splits, tab groups, the left,
right and bottom panels, a stack of overlays, frames with buttons), New tab menu entries and `aloft overlay`, the
keyboard schemes, project windows, the Electron app in `desktop/` (ADRs 0022, 0023) and `aloft service` (launchd and
systemd); its machine checks are in `docs/spikes/step-3.2.md`. Open items are in `docs/backlog/`. Not built yet:
plugins, agent adapters, the Browser, remote access (later Step 3 runs). The UX for Step 3 is designed: `docs/ux/`
(start at its README; clickable mock-ups, the design system, the v1 findings), and every Step 3 screen follows it.

## Layout

- `protocol/`: the Rust protocol types, the one source of truth (ADR 0007). A method is a `Method` impl plus a line in
  `registry!` (`protocol/src/methods/mod.rs`).
- `daemon/`: the daemon. `access.rs` is the one grant rule, `router.rs` the one enforcement point, `http.rs` the TCP
  front door (loopback only: the client's files, `/auth/redeem`, `/ws`), `server.rs` the WebSocket connections, from
  there or from `aloft`'s local socket. `store/` and `migrations/` are the SQLite store (`agentloft.db`, forward-only
  migrations, a backup first), `auth/` the credentials, pairing links and invites; `access.rs` also holds
  the guest projection. The data folder (`AGENTLOFT_DATA_DIR` in tests, else the platform's) must be 0700; it holds
  the store (credentials only as hashes), `access.log` and the `local-token` file, this Mac's credential.
- `daemon/src/layout/`: a project's layout as pure functions (the invariants and caps; a refusal changes nothing).
- `aloft/`: the command-line client over the local socket; `aloft open` prints a one-time sign-in link and opens it,
  `aloft overlay` opens a program over the project's windows, `aloft service` installs the login service.
- `sdk/`: the TS client over the generated `sdk/src/protocol.gen.ts`, and in `sdk/src/xterm/` the terminal pieces the
  web client and `desktop/` share.
- `client/`: the web client (React, Vite), built to `client/dist`, which the daemon embeds; see its README.
  `client/e2e/` runs it against a real daemon on throwaway data (`fixture.ts`); `client/e2e/goals/` holds one spec per
  goal of Steps 3.1 (1 to 6) and 3.2 (7 to 12), in Chromium and WebKit.
- `desktop/`: the Electron app (ADR 0022): project windows onto the local daemon's web client, signed in by one-time
  window tickets, the system's own dialogs before access widens (ADR 0023), the menu, start and quit, the first run.
  See its README.
- `bench/`: starts the release daemon and measures idle memory, echo latency and ping latency under a flood, against
  budgets.

## Commands

- `cargo test`, `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all` (width 120, `rustfmt.toml`).
- `cargo run -p agentloft-protocol --bin gen`: regenerate `sdk/src/protocol.gen.ts` and `protocol/capabilities.md`
  after any protocol change, and commit both (tests compare the bytes).
- `pnpm install` once at the root (a pnpm workspace: `client/`, `sdk/`, `desktop/`), then `pnpm -C sdk typecheck`
  (includes `test/types.check.ts`, compile-time checks of the typed client) and `pnpm -C sdk test` (builds the daemon
  and runs it end to end; the daemon is started with `--exit-with-stdin`, so it never outlives the runner).
- `pnpm -C client typecheck`, `pnpm -C client lint`, `pnpm -C client test` (builds, then Vitest), `pnpm -C client e2e`
  (builds the client, then the daemon embedding it, then Playwright in Chromium and WebKit; once:
  `pnpm -C client exec playwright install chromium webkit`; Playwright's WebKit runs only on Ubuntu-like systems, so
  elsewhere add `--project=chromium` after `pnpm -C client e2e --`). Build the client before a release daemon: without
  `client/dist` the daemon serves a "how to build" page.
- WebKit off Ubuntu: run Playwright's server in its own image and point the tests at it. Once per session:
  `podman run -d --rm --name pw-webkit --network host --init mcr.microsoft.com/playwright:v1.66.0-noble /bin/sh -c
  "cd /tmp && npx -y playwright@1.66.0 run-server --port 39123 --host 127.0.0.1"` (the versions match
  `@playwright/test`); then, after `pnpm -C client build` and `cargo build -p agentloft-daemon -p aloft`,
  `PW_TEST_CONNECT_WS_ENDPOINT=ws://127.0.0.1:39123/ pnpm -C client exec playwright test --project=webkit`; stop it
  with `podman stop pw-webkit`. The Chromium project sends a Windows user agent everywhere (`client/README.md`).
- CI (`.github/workflows/ci.yml`) runs only when started by hand (`gh workflow run ci`): run the suites here and on
  the Mac before work goes into main.
- `pnpm -C desktop typecheck`, `pnpm -C desktop test`, `pnpm -C desktop e2e` (build the daemon and `aloft` first;
  on Linux the windows are drawn offscreen).
- Try it: `cargo run -p agentloft-daemon --bin agentloft-daemon` (port 7433, the real data folder), then
  `cargo run -p aloft -- open` prints a one-time link and opens it (`--print` only prints). For a throwaway run, set
  `AGENTLOFT_DATA_DIR` to a new folder under `/tmp` (mode 0700; the socket path must stay short), `HOME` inside it and
  `--port` to a free port. Never run `claude` or `codex` in a tab of a test daemon.
- `cargo build --release -p agentloft-daemon -p agentloft-bench && target/release/agentloft-bench`: the bench. One
  line per measure; exit 1 is a failed gate, 2 a bench that could not run. The defaults are CI's budgets (memory < 50
  MB, echo p99 < 50 ms, flood ping reported); on a person's machine add `--echo-p99-ms 10 --flood-ping-p99-ms 50`.
  `--only rss,echo,flood` picks measures; `--daemon <path>` runs another build.

## Rules that are code

- A method without a capability does not compile (`Method` has no defaults; the doctest in `protocol/src/lib.rs`).
- A protocol method without a daemon handler stops the daemon at start (`Router::missing`).
- `allows` matches exhaustively over capabilities and principals: a new variant needs a decision for each.
- No 64-bit integers on the wire (`no_64_bit_integers_on_the_wire`).
- The grant matrix is a property test (`daemon/src/access/tests.rs`): `allows` against an oracle for every grant,
  capability and target; a guest never holds write or manage.
- A guest's view is one projection, property-tested: one project, no folder, no argv, no settings or access.
- An unknown or missing target is refused, even for the owner (`router.rs` tests); missing or ended is nobody.
- No secret in stderr, `access.log` or the store (`daemon/tests/no_secret_anywhere.rs`).
- A removed guest's socket gets only the 4403 close, even mid-flood (`daemon/tests/goals_wire.rs`).
