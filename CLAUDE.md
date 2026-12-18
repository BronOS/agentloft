# agentloft

Read `docs/design/foundations.md` first (source of truth). Decisions: `docs/decisions/` (ADRs; a changed decision is
a new ADR, the design doc is edited in place, never "§N overrides"). v1 lessons: `docs/v1-invariants.md` (every
cc-cockpit rule mapped to keep, plugin, structural or drop, each with its ADR).

Next: Step 3.4 (agents), starting with Shape: read `docs/handoff.md`.

State: Steps 1 and 2 passed (protocol skeleton; walking skeleton with real ptys, viewers and the bench; reports in
`docs/spikes/step-2.md`). Step 3.1 (daemon core) added the store, the permission layer (owner devices, `aloft open`
pairing, read-only guests by invite link, revoke), terminal tabs that survive a daemon restart, and the web client
with the main window, settings and the guest view, served by the daemon on `http://localhost:7433`; its report is
`docs/spikes/step-3.1.md`. Step 3.2 (layout and desktop) added the layout per project (splits, tab groups, the left,
right and bottom panels, a stack of overlays, frames with buttons), New tab menu entries and `aloft overlay`, the
keyboard schemes, project windows, the Electron app in `desktop/` (ADRs 0022, 0023) and `aloft service` (launchd and
systemd); its machine checks are in `docs/spikes/step-3.2.md`. Step 3.3 (plugin runtime) added plugins (ADRs 0024
to 0032): a manifest approved in plain words, backends on a bundled, pinned Deno behind the daemon's fences, views
in tabs, panels, overlays and bar slots, actions and the command palette, the Plugins settings pages, installs from
a git tag, the index or a linked folder, `aloft plugin` and plugins' own `aloft` commands, guests seeing only
guest-aware plugins the owner made visible, and the SDK the daemon serves (API 1.0, still the `1.0.0-dev` release).
Its Deno measurements and build checks are `docs/spikes/step-3.3-deno.md`; writing a plugin is
`docs/plugins/guide.md`. It first ran on macOS on 2026-12-18 (the Mac checks are in that spike report). Open items
are in `docs/backlog/`. Not built yet: agent adapters, rooms, the Browser, transfers, remote access (later Step 3 runs),
and no plugin for people (Step 4). The UX for Step 3 is designed: `docs/ux/` (start at its README; clickable
mock-ups, the design system, the v1 findings), and every Step 3 screen follows it.

## Layout

- `protocol/`: the Rust protocol types, the one source of truth (ADR 0007). A method is a `Method` impl plus a line in
  `registry!` (`protocol/src/methods/mod.rs`). `protocol/src/plugin/` holds the plugin side: the manifest (one type,
  unknown fields refused), the `host.*` methods a backend calls, `plugin.call`, and the table of which API version
  each part came in (`since.rs`).
- `daemon/`: the daemon. `access.rs` is the one grant rule, `router.rs` the one enforcement point, `http.rs` the TCP
  front door (loopback only: the client's files, `/auth/redeem`, `/ws`), `server.rs` the WebSocket connections, from
  there or from `aloft`'s local socket. `store/` and `migrations/` are the SQLite store (`agentloft.db`, forward-only
  migrations, a backup first), `auth/` the credentials, pairing links and invites; `access.rs` also holds
  the guest projection. The data folder (`AGENTLOFT_DATA_DIR` in tests, else the platform's) must be 0700; it holds
  the store (credentials only as hashes), `access.log` and the `local-token` file, this Mac's credential.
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
- `plugins/`: QA's test plugins (`test.runtime`, `test.provider`, `test.hidden`), written only against the public
  API and driven through their `probe` command; see its README. None ships to users.
- `aloft/`: the command-line client over the local socket; `aloft open` prints a one-time sign-in link and opens it,
  `aloft overlay` opens a program over the project's windows, `aloft service` installs the login service,
  `aloft plugin` links, installs and manages plugins, and `aloft [--stdin] <name>` runs a plugin's own command
  (stdin is sent only with `--stdin`).
- `sdk/`: the TS client over the generated `sdk/src/protocol.gen.ts`, and in `sdk/src/xterm/` the terminal pieces the
  web client and `desktop/` share. For plugins: `sdk/src/plugin/` (the backend's module, `agentloft:plugin`, over the
  generated `plugin.gen.ts`), `sdk/view/` (the page module, `view.js`), `sdk/plugin-api/` (the API as data:
  `api.json`, the manifest's schema, `since.json`) and `sdk/releases/<version>/`, which the daemon embeds and serves
  and which never change once written. `sdk/scripts/freeze.mjs` is the guard: within a major only additions.
- `client/`: the web client (React, Vite), built to `client/dist`, which the daemon embeds; see its README.
  `client/e2e/` runs it against a real daemon on throwaway data (`fixture.ts`); `client/e2e/goals/` holds one spec per
  goal of Steps 3.1 (1 to 6), 3.2 (7 to 12) and 3.3 (13 to 20), in Chromium and WebKit. `client/src/plugins/` shows
  views and actions (`frameFocus.ts` keeps a page from taking the keyboard, ADR 0032);
  `client/src/settings/plugins/` are the Plugins pages.
- `desktop/`: the Electron app (ADR 0022): project windows onto the local daemon's web client, signed in by one-time
  window tickets, the system's own dialogs before access widens (ADR 0023), the menu, start and quit, the first run.
  See its README.
- `bench/`: starts the release daemon and measures idle memory, echo latency and ping latency under a flood, against
  budgets; with `bench/plugin`, a plugin backend's idle memory and the echo while one is busy.
- `docs/plugins/guide.md`: writing a plugin against the SDK.

## Commands

- `scripts/fetch-deno` once (again after `runtime/deno.toml` changes): puts the pinned Deno at
  `target/runtime/deno`, checked against the pin. The tests that need it fail with this command when it is missing;
  they never skip.
- `cargo test`, `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all` (width 120, `rustfmt.toml`).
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
  elsewhere run one engine: `pnpm -C client build`, `cargo build -p agentloft-daemon -p aloft`, then
  `pnpm -C client exec playwright test --project=chromium`; `pnpm -C client e2e -- --project=chromium` does not pass
  the flag on). Build the client before a release daemon: without `client/dist` the daemon serves a "how to build"
  page.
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
  `--port` to a free port. Never run `claude` or `codex` in a tab of a test daemon. A plugin to try:
  `cargo run -p aloft -- plugin link plugins/test.runtime --project <an open project's folder>` (it prints what the
  plugin may do and asks before approving), then `aloft probe who` from that folder; `aloft plugin` lists the rest.
- `cargo build --release -p agentloft-daemon -p agentloft-bench && target/release/agentloft-bench`: the bench. One
  line per measure; exit 1 is a failed gate, 2 a bench that could not run. The defaults are CI's budgets (memory < 50
  MB, echo p99 < 50 ms, flood ping reported); on a person's machine add `--echo-p99-ms 10 --flood-ping-p99-ms 50`.
  `--only rss,echo,flood,host,echo-busy` picks measures; `--daemon <path>` runs another build.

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
- A plugin's backend is refused every core method, and a program it started reaches only plugin commands, before any
  grant is read (`a_plugin_is_refused_every_core_method`, `a_plugin_child_reaches_only_commands` in `router.rs`).
- From a desktop window, every method that widens access needs that window's own approval, a plugin's approval,
  settings grant and guest visibility included (`every_widening_method_needs_an_approval_from_a_window`).
- A plugin method whose area is not built answers `unavailable`, never success
  (`a_method_over_a_port_not_built_never_succeeds`).
- Deno's flags come from one function: no forbidden flag for any grants, and the net deny list is never shorter
  (`no_forbidden_flag_for_any_grants`, `the_deny_list_is_never_shorter`, `daemon/src/plugins/deno/tests.rs`).
- The file fence is one function, property-tested: nothing resolves outside the granted folder
  (`nothing_resolves_outside_the_root`, `daemon/src/plugins/fence_tests.rs`).
- The guest closure never widens by a hidden plugin (`the_closure_never_widens_by_a_hidden_plugin`,
  `the_closure_is_closed`, `daemon/src/plugins/closure_tests.rs`).
- A plugin's secret, a secret setting and a sign-in's refresh token are kept only sealed
  (`daemon/tests/no_secret_anywhere.rs`).
- The plugin API within a major only grows (`only_additions_within_a_major`, `api_json_is_current`,
  `sdk/test/plugin/freeze.test.ts`). The guard arms when a major's first release is cut: `1.0.0-dev` freezes nothing
  yet (`the_guard_arms_at_the_cut`).
- A released SDK folder never changes (`a_release_never_changes`, `sdk/test/plugin/releases.test.ts`).
- The manifest refuses unknown fields, and its committed schema and the table of API versions are current
  (`the_schema_closes_every_object`, `committed_manifest_schema_is_current`, `committed_since_table_is_current`).
