# Step 3.1: daemon core (run 011): integration report

Step 3.1 built the store, the permission layer (owner devices, `aloft open` pairing, read-only guests by invite link,
revoke), terminal tabs that survive a daemon restart, and the web client (main window, settings, guest view). This
report is T6's: the five goals checked by hand in a real browser and as specs, the suites, the bench and CI. Brief:
the run's `brief.md`; decisions D-1 to D-23.

## The goals

Each goal was tried by hand in Chrome against a daemon on throwaway data (its own data folder and HOME under `/tmp`,
`/bin/sh` as the shell), then written as a spec in `client/e2e/goals/`, run in Chromium and WebKit on the fixture's
real daemon. Each negative check has a positive control beside it.

| Goal | Spec | Result |
|---|---|---|
| 1. `aloft open` prints a one-time link; second use is refused; refused inside a tab; loopback only | `1-open.spec.ts` | passes |
| 2. A folder by path; Shell, a menu entry and "Command…" in order; argv never through a shell; the dropdown | `2-tabs.spec.ts` | passes |
| 3. Browser closed and reopened: same shell process and screen; daemon restart: same projects, tabs, ids, order and settings, shells fresh, commands stopped with Run again (D-4); still signed in; 127.0.0.1 redirects | `3-restart.spec.ts` | passes |
| 4. A guest per scope (D-2) in a second window (D-1): sees its scope only, cannot type (D-3), no other project, path or settings; removed, its window ends at once | `4-guest.spec.ts` | passes, except one finding below |
| 4. Revoke on the wire: a guest removed mid-flood gets no answer to a request written after the removal response, and its socket ends with 4403 before that response arrives; the credential stays dead | `daemon/tests/goals_wire.rs` | passes |
| 5. Settings pages: projects and the guest list, live; axe clean in both schemes | `5-settings.spec.ts` | passes, except two findings below |

The two-minute expiry of a pairing link is checked by the unit test `daemon/src/auth/pairing.rs`
(`expires_after_two_minutes`), not end to end: a spec would wait two minutes.

## Findings left open at the end of T6

Each has a spec that fails until it is fixed (Chromium and WebKit alike).

- **A guest sees a command's argv** (must: a stated guest rule, broken by default). "Command…" makes the whole
  command line the tab's person title (`client/src/main/Main.tsx:317`), and a guest is shown titles: the argv reaches
  the guest's tab list, header and window title, against the design's "a guest never sees argv". Spec:
  `4-guest.spec.ts`, "a guest never learns a command's argv". Beside it (nit): the guest's card header calls a
  command tab "shell" (`Main.tsx:283`); spec "a guest's card header does not call a command tab a shell".
- **A paired device is named with the UTC day** (nit). "Chrome, paired 2026-12-16" on an evening of 2026-12-15 (EST),
  beside a guest "since Dec 15" in local time (`daemon/src/http.rs:272`). Spec: `5-settings.spec.ts`, in
  `Pacific/Pago_Pago` (one of the two zones always differs from UTC); it passes once the name uses the browser's day
  or carries no day.
- **D-23 not built at 8f75ed0**: This Mac's Trusted chip sits 3 px off the name's line, and the row says "seen never".
  Spec: `5-settings.spec.ts`, "This Mac … (D-23)".

The mock-up comparison (main, dropdown, + menu, guest view, settings, sign-in, invite) found no missing 3.1 element
beyond "Disconnect" on another device; the rest are small visual differences, listed in the QA report.

## Suites and bench (macOS, this Mac, 2026-12-16)

- `pnpm -C client typecheck`, `lint`, `test`: pass. `cargo fmt --check`, `cargo clippy --all-targets -D warnings`:
  pass. `cargo test`: 366 passed, 1 ignored. `pnpm -C sdk typecheck`, `pnpm -C sdk test`: 111 passed, 1 todo (the
  known OSC 8 gap, `docs/backlog/osc8-hyperlinks-not-in-snapshot.md`).
- `pnpm -C client e2e` (Chromium and WebKit, goals included): 75 passed, 8 failed, the four failing specs above in
  each browser.
- Bench, release, `--echo-p99-ms 10 --flood-ping-p99-ms 50`: idle RSS 9.3 MB (< 50), echo p99 0.14 ms (< 10), flood
  ping p99 0.09 ms (< 50): pass. Both gates fail on an impossible budget (exit 1), as CI checks.

## CI

`.github/workflows/ci.yml` runs every layer on `ubuntu-latest` and `macos-latest`; the e2e step now runs the goals in
WebKit too (its timeout raised to 25 minutes). This run could not push, so CI was not observed: **Linux is not
verified**, and macOS was run locally as above. The macOS hosted runner has never been acquired for this repo
(`docs/backlog/macos-ci-runner-never-acquired.md`).

## Backlog

- Closed: `no-websocket-ping-or-idle-timeout.md` (the server pings every 10 s and drops a silent connection after 25 s,
  freeing its size: `daemon/src/server/tests.rs`, `a_silent_connection_is_dropped_and_its_size_freed`).
- Kept: `snapshot-size-and-attach-rate.md` (it now describes what is left after the caps: a worst-case snapshot of
  about 30 MB); `daemon-review-nits-step-2.md` (one of its four points checked and still open, `CLOSE_LINGER` is
  5 s; the others not checked).
- Added: `fold-terminal-exit-into-terminal-changed.md` (3.2), `pairing-link-visible-in-ps-on-linux.md` (3.6).
